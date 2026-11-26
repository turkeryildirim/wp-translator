import { openDb } from '../src/db/open.ts';
import { resolveDbPath } from '../src/db/path.ts';
import { listAiAgents } from '../src/db/aiSettings.ts';
import { fetchQueuePage, setTranslationStatus, type QueueRow } from '../src/wporg/reviewer.ts';
import { judgeSubmissions } from '../src/server/judge.ts';
import type { Engine } from '../src/server/translate.ts';

interface RescueOptions {
  apply: boolean;
  projectSlug?: string;
  fromSlug?: string;
  maxPagesPerQueue: number;
  pauseMs: number;
}

interface LoggedRejection {
  /** GlotPress's id of the translation that was rejected; the only thing rows are matched on. */
  translationId: number;
  source: string;
  translation: string;
  slug: string;
  reason: string;
}

function parseCliArgs(): RescueOptions {
  const args = process.argv.slice(2);
  let apply = false;
  let projectSlug: string | undefined;
  let fromSlug: string | undefined;
  let maxPagesPerQueue = 50;
  let pauseMs = 250;

  for (const arg of args) {
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else if (arg.startsWith('--project=')) projectSlug = arg.slice('--project='.length).trim();
    else if (arg.startsWith('--from=')) fromSlug = arg.slice('--from='.length).trim();
    else if (arg.startsWith('--max-pages=')) maxPagesPerQueue = parseInt(arg.slice('--max-pages='.length), 10) || 50;
    else if (arg.startsWith('--pause=')) pauseMs = parseInt(arg.slice('--pause='.length), 10) || 250;
  }

  return { apply, projectSlug, fromSlug, maxPagesPerQueue, pauseMs };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function getProjectPaths(slug: string, cookie: string): Promise<string[]> {
  // Check if theme first
  const themeUrl = `https://translate.wordpress.org/projects/wp-themes/${slug}/`;
  try {
    const res = await fetch(themeUrl, { headers: { Cookie: cookie, 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) {
      return [`wp-themes/${slug}`];
    }
  } catch {}

  // Check if plugin
  const pluginUrl = `https://translate.wordpress.org/projects/wp-plugins/${slug}/`;
  try {
    const res = await fetch(pluginUrl, { headers: { Cookie: cookie, 'User-Agent': 'Mozilla/5.0' } });
    if (res.ok) {
      const html = await res.text();
      const regex = /href="\/projects\/wp-plugins\/[^\/]+\/([^\/]+)\/tr\/default\/"/gi;
      const sets = new Set<string>();
      let m: RegExpExecArray | null;
      while ((m = regex.exec(html)) !== null) {
        if (m[1]) sets.add(`wp-plugins/${slug}/${m[1]}`);
      }
      if (sets.size > 0) return Array.from(sets);
      return [
        `wp-plugins/${slug}/dev`,
        `wp-plugins/${slug}/stable`,
        `wp-plugins/${slug}/dev-readme`,
        `wp-plugins/${slug}/stable-readme`,
      ];
    }
  } catch {}

  return [`wp-plugins/${slug}/dev`, `wp-plugins/${slug}/stable`];
}

async function main() {
  const options = parseCliArgs();
  console.log(`=== WP-Translator Log Tabanlı Kurtarma (Rescue) Modülü ===`);
  console.log(`Mod: ${options.apply ? 'UYGULAMA (APPLY - translate.wordpress.org üzerinde onaylanacak)' : 'SİMÜLASYON (DRY-RUN - sadece analiz edilecek)'}`);
  if (options.projectSlug) console.log(`Hedef Proje: ${options.projectSlug}`);
  if (options.fromSlug) console.log(`Başlangıç Projesi (--from): ${options.fromSlug}`);

  const db = openDb(resolveDbPath());
  const cookieRow = db.prepare("SELECT value FROM app_settings WHERE key = 'wporg_cookie'").get() as { value: string } | undefined;
  const cookie = cookieRow?.value;

  if (!cookie) {
    console.error('Hata: wporg_cookie bulunamadı! Lütfen önce panelden giriş yapın.');
    process.exit(1);
  }

  // Determine AI Engine & Model
  const agents = listAiAgents(db);
  const activeAgent = agents.find((a) => a.enabled) ?? agents[0];
  const engine = (activeAgent?.id || 'agy') as Engine;
  const model = activeAgent?.model.trim() || activeAgent?.defaultModel.trim() || undefined;

  console.log(`Kullanılan AI Motoru: ${activeAgent?.name || engine} (${model || 'varsayılan'})`);

  // Rejections that were actually applied: action 'rejected' only (never
  // candidates, errors or indeterminate attempts). queue_actions holds the latest
  // run only; system_logs (90-day retention) is the fallback when that run rejected
  // nothing, and covers the earlier runs only through its own rows.
  const rejectionsBySlug = new Map<string, LoggedRejection[]>();
  const addRejection = (r: LoggedRejection): void => {
    const list = rejectionsBySlug.get(r.slug) ?? [];
    if (!list.some((x) => x.translationId === r.translationId)) list.push(r);
    rejectionsBySlug.set(r.slug, list);
  };

  const fromActions = db
    .prepare(
      `SELECT translation_id AS translationId, slug, source, translation, ifnull(reason, '') AS reason
         FROM queue_actions WHERE action = 'rejected'`,
    )
    .all() as LoggedRejection[];
  for (const r of fromActions) addRejection(r);

  if (fromActions.length === 0) {
    const logRows = db
      .prepare(`SELECT details FROM system_logs WHERE category = 'queue_worker' AND details IS NOT NULL`)
      .all() as { details: string }[];
    for (const r of logRows) {
      try {
        const d = JSON.parse(r.details) as Record<string, unknown>;
        if (d.action !== 'rejected' || typeof d.translationId !== 'number') continue;
        addRejection({
          translationId: d.translationId,
          slug: String(d.projectSlug ?? ''),
          source: String(d.source ?? ''),
          translation: String(d.translation ?? ''),
          reason: String(d.reason ?? ''),
        });
      } catch {
        // not a JSON details payload
      }
    }
  }

  let targetSlugs = Array.from(rejectionsBySlug.keys()).map((slug) => ({
    slug,
    count: rejectionsBySlug.get(slug)!.length,
  }));

  // Sort ascending by count so smaller queues complete first
  targetSlugs.sort((a, b) => a.count - b.count);

  if (options.projectSlug) {
    targetSlugs = targetSlugs.filter((s) => s.slug === options.projectSlug);
    if (targetSlugs.length === 0) {
      targetSlugs = [{ slug: options.projectSlug, count: 0 }];
    }
  }

  if (options.fromSlug) {
    const fromIdx = targetSlugs.findIndex((s) => s.slug === options.fromSlug);
    if (fromIdx !== -1) {
      targetSlugs = targetSlugs.slice(fromIdx);
    }
  }

  console.log(`Loglardan tespit edilen toplam proje sayısı: ${targetSlugs.length}`);
  const totalLoggedRejections = targetSlugs.reduce((acc, s) => acc + s.count, 0);
  console.log(`Hedef projelerdeki loglanmış ret sayısı: ~${totalLoggedRejections}`);

  let totalMatchedRows = 0;
  let totalRescued = 0;
  let totalConfirmedRejected = 0;
  let totalErrors = 0;

  for (let idx = 0; idx < targetSlugs.length; idx++) {
    const { slug, count } = targetSlugs[idx]!;
    const loggedList = rejectionsBySlug.get(slug) || [];
    console.log(`\n--------------------------------------------------------------------------------`);
    console.log(`[${idx + 1}/${targetSlugs.length}] Proje: ${slug} (Loglardaki ret sayısı: ${count})`);
    console.log(`--------------------------------------------------------------------------------`);

    // Rows are matched on the logged translationId only. Matching on text, or on
    // the source alone, re-approved other people's different translations of the
    // same string.
    const byId = new Map(loggedList.map((l) => [l.translationId, l]));
    const matchLogRow = (row: QueueRow): LoggedRejection | undefined => byId.get(row.translationId);

    const paths = await getProjectPaths(slug, cookie);
    await sleep(options.pauseMs);

    let foundForProject = 0;

    for (const projectPath of paths) {
      const queueUrl = `https://translate.wordpress.org/projects/${projectPath}/tr/default/?filters[status]=rejected`;
      let currentUrl: string | undefined = queueUrl;
      let pageNum = 1;

      while (currentUrl && pageNum <= options.maxPagesPerQueue) {
        let page;
        try {
          page = await fetchQueuePage(currentUrl, cookie);
        } catch (err: any) {
          console.error(`  - Sayfa çekilemedi (${currentUrl}): ${err.message}`);
          totalErrors++;
          break;
        }

        if (page.rows.length === 0) {
          break;
        }

        // Filter rows that were rejected in our logs
        const matchingRows: { row: QueueRow; log: LoggedRejection }[] = [];
        for (const row of page.rows) {
          const matched = matchLogRow(row);
          if (matched) {
            matchingRows.push({ row, log: matched });
          }
        }

        if (matchingRows.length > 0) {
          console.log(`  > ${projectPath} (Sayfa ${pageNum}): ${page.rows.length} satırdan ${matchingRows.length} tanesi loglarımızla eşleşti.`);
          totalMatchedRows += matchingRows.length;
          foundForProject += matchingRows.length;

          // Judge matching submissions
          const judgeItems = matchingRows.map(({ row }) => ({
            id: row.translationId,
            source: row.source,
            ...(row.sourcePlural ? { sourcePlural: row.sourcePlural } : {}),
            translation: row.translation,
            ...(row.translationPlural ? { translationPlural: row.translationPlural } : {}),
            ...(row.context ? { context: row.context } : {}),
          }));

          let judgeResult;
          try {
            judgeResult = await judgeSubmissions(
              db,
              { projectPath, items: judgeItems },
              { engine, model },
            );
          } catch (err: any) {
            console.error(`    Değerlendirme hatası: ${err.message}`);
            totalErrors++;
            break;
          }

          const judgementMap = new Map(judgeResult.judgements.map((j) => [j.id, j]));

          for (const { row, log } of matchingRows) {
            const judgement = judgementMap.get(row.translationId);
            const verdict = judgement?.verdict ?? 'unknown';
            const reason = judgement?.reason ?? '';

            if (verdict === 'exact' || verdict === 'agreed') {
              totalRescued++;
              console.log(`    ✓ [KURTARILACAK (${verdict.toUpperCase()})] #${row.translationId}: "${row.source}" → "${row.translation}"`);
              console.log(`      Eski ret nedeni : ${log.reason}`);
              console.log(`      Yeni gerekçe    : ${reason}`);

              if (options.apply) {
                if (!row.approveNonce) {
                  console.error(`      ✗ Onaylanamadı: Satır #${row.translationId} için approveNonce bulunamadı.`);
                  totalErrors++;
                  continue;
                }

                try {
                  await setTranslationStatus(page.setStatusUrl, row.translationId, 'current', row.approveNonce, cookie);
                  console.log(`      ✓ Başarıyla onaylandı (current durumuna alındı)!`);

                  db.prepare(`
                    INSERT INTO system_logs (category, level, message, details, created_at)
                    VALUES (?, ?, ?, ?, datetime('now', 'localtime'))
                  `).run(
                    'queue_worker',
                    'info',
                    `✓ KURTARILDI (ONAYLANDI): "${row.source}" → "${row.translation}" (${slug}) [${reason}]`,
                    JSON.stringify({
                      action: 'rescued_approve',
                      translationId: row.translationId,
                      originalId: row.originalId,
                      rowId: row.rowId,
                      projectSlug: slug,
                      projectPath,
                      source: row.source,
                      translation: row.translation,
                      verdict,
                      reason,
                      previousReason: log.reason,
                    }),
                  );
                  await sleep(options.pauseMs);
                } catch (err: any) {
                  console.error(`      ✗ Onaylama isteği başarısız: ${err.message}`);
                  totalErrors++;
                }
              }
            } else {
              totalConfirmedRejected++;
              console.log(`    ✗ [HAKLI RET KORUNDU (${verdict.toUpperCase()})] #${row.translationId}: "${row.source.slice(0, 40)}" → "${row.translation.slice(0, 40)}"`);
              console.log(`      Gerekçe: ${reason}`);
            }
          }
        }

        // If we found all logged items for this project, stop searching further pages
        if (foundForProject >= count && count > 0) {
          break;
        }

        currentUrl = page.nextPageUrl;
        pageNum++;
        await sleep(options.pauseMs);
      }

      if (foundForProject >= count && count > 0) {
        break;
      }
    }
  }

  console.log('\n=============================================');
  console.log('             KURTARMA RAPORU                 ');
  console.log('=============================================');
  console.log(`Loglarla Eşleşen İncelenen Satır  : ${totalMatchedRows}`);
  console.log(`Kurtarılan ve Onaylanan (False +) : ${totalRescued}`);
  console.log(`Haklı Ret Olarak Kalan (True -)   : ${totalConfirmedRejected}`);
  console.log(`Karşılaşılan Hatalar              : ${totalErrors}`);
  console.log('=============================================\n');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
