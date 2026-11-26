<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  addUnitsToGlossary,
  enabledAgents,
  overrideCheck,
  requestSingleProposal,
  saveUnit,
  unitDetail,
  type AiAgent,
  type AiMemorySuggestion,
  type GlossarySuggestion,
  type SingleProposal,
  type TmSuggestion,
  type Unit,
  type UnitDetail,
} from './api.ts';
import Legend from './Legend.vue';
import Reveal from './Reveal.vue';
import { useCaretTarget } from './insertAtCaret.ts';
import { notify } from './notify.ts';
import { POS_OPTIONS, formatPos } from './pos.ts';
import { isBlocked } from './blocked.ts';
import { createTicket } from './ticket.ts';

/**
 * Selection lives on the screen above, with the actions that consume it.
 */
const props = defineProps<{
  units: Unit[];
  picked: number[];
  projectId?: number | undefined;
  projectPath?: string | undefined;
  activeEngine?: string | undefined;
  /** The list is being reloaded: what is shown is about to be replaced. */
  busy?: boolean;
}>();
const emit = defineEmits<{ changed: [Unit]; bulk: []; 'update:picked': [number[]]; page: [] }>();

const pickedSet = computed(() => new Set(props.picked));

function setPicked(id: number, on: boolean): void {
  const next = new Set(props.picked);
  if (on) next.add(id);
  else next.delete(id);
  emit('update:picked', [...next]);
}

const allPickedOnPage = computed(
  () => props.units.length > 0 && props.units.every((u) => pickedSet.value.has(u.id)),
);

const somePickedOnPage = computed(
  () => !allPickedOnPage.value && props.units.some((u) => pickedSet.value.has(u.id)),
);

const selectAllCheckbox = ref<HTMLInputElement | null>(null);

watch(
  [somePickedOnPage, selectAllCheckbox],
  () => {
    if (selectAllCheckbox.value) {
      selectAllCheckbox.value.indeterminate = somePickedOnPage.value;
    }
  },
  { flush: 'post' },
);

function toggleSelectAll(checked: boolean): void {
  const ids = props.units.map((u) => u.id);
  const next = new Set(props.picked);
  if (checked) {
    for (const id of ids) next.add(id);
  } else {
    for (const id of ids) next.delete(id);
  }
  emit('update:picked', [...next]);
}

const cursor = ref(0);
const editing = ref(false);
/** Both halves of a translation; `many` is unused unless the source has a plural. */
interface Draft {
  one: string;
  many: string;
  /** The stored text this edit was typed over, to notice the server moving on. */
  baseOne: string;
  baseMany: string;
}

// Keyed by unit id rather than by row index, so a draft survives the list being
// reloaded under it.
const drafts = ref(new Map<number, Draft>());
const editor = ref<HTMLTextAreaElement | null>(null);
const rowEls = ref<HTMLElement[]>([]);

// Clicking a marker in the source puts the character it stands for into the
// translation, at the caret of the field last used (singular when none was).
const caret = useCaretTarget<'one' | 'many'>('one');
const bindOne = caret.bind('one');
const bindMany = caret.bind('many');
const setEditor = (el: unknown): void => {
  editor.value = el instanceof HTMLTextAreaElement ? el : null;
  bindOne(el);
};

const current = computed(() => props.units[cursor.value]);

const detail = ref<UnitDetail | null>(null);
const loadingDetail = ref(false);

/**
 * Fetch the inspector's details for one row. A reply is kept only while that
 * row is still the one on screen: a slower, older answer would otherwise show
 * another row's references, comments and suggestions.
 */
async function refreshDetail(id: number): Promise<void> {
  loadingDetail.value = true;
  try {
    const fetched = await unitDetail(id);
    if (current.value?.id === id) detail.value = fetched;
  } catch {
    if (current.value?.id === id) detail.value = null;
  } finally {
    if (current.value?.id === id) loadingDetail.value = false;
  }
}

watch(
  () => current.value?.id,
  async (id) => {
    detail.value = null;
    if (!id) {
      loadingDetail.value = false;
      return;
    }
    await refreshDetail(id);
  },
  { immediate: true },
);

/** A glossary fill names the store it came from: the Sözlük or the Terim Bankası. */
function provenanceOf(unit: Pick<Unit, 'provenance' | 'filledFrom'>): { label: string; hint: string } {
  if (unit.provenance === 'glossary' && unit.filledFrom === 'termbank') {
    return { label: 'Terim Bankası', hint: 'Çeviri Terim Bankası’ndan dolduruldu' };
  }
  return PROVENANCE[unit.provenance!];
}

const PROVENANCE: Record<NonNullable<Unit['provenance']>, { label: string; hint: string }> = {
  glossary: { label: 'Sözlük', hint: 'Çeviri Sözlük’ten dolduruldu' },
  ai: { label: 'AI', hint: 'Çeviriyi yapay zekâ üretti' },
  human: { label: 'İnsan', hint: 'Çeviriyi siz yazdınız ya da düzelttiniz' },
};

/** A note for what the service did NOT have; what it did have is `upstreamText`. */
const upstreamNote = computed((): string | null => {
  const unit = current.value;
  if (!unit || unit.upstream !== 'untranslated') return null;
  return 'wp.org’da bu dizge çevrilmemişti.';
});

/**
 * The translation translate.wordpress.org had when this project was imported or
 * reloaded, shown only when it differs from the row's current text. Projects
 * imported before the text was kept have none, and then nothing is shown.
 */
const upstreamText = computed((): { one: string; many: string | null } | null => {
  const unit = current.value;
  const fetched = detail.value;
  if (!unit || !fetched?.upstreamMsgstr) return null;
  const one = fetched.upstreamMsgstr;
  const many = fetched.upstreamMsgstrPlural ?? null;
  if (one === (unit.msgstr ?? '') && (many ?? '') === (unit.msgstrPlural ?? '')) return null;
  return { one, many };
});

const singlePos = ref('auto');
const addingToGlossary = ref(false);

/** Only approved translations may enter the Sözlük; the server refuses the rest. */
const NOT_APPROVED_NOTE = 'Yalnızca onaylı çeviriler Sözlüğe eklenebilir. Önce çeviriyi onaylayın.';
const addTitle = (unit: Unit): string =>
  unit.state === 'ok'
    ? 'Bu çeviriyi Sözlüğe ekle (eskileri ezmez)'
    : NOT_APPROVED_NOTE;

async function addCurrentToGlossary(): Promise<void> {
  const unit = current.value;
  if (!unit || !props.projectId) return;
  const draft = draftOf(unit);
  const translation = draft.one.trim();
  if (!translation) {
    notify('error', 'Sözlüğe eklemek için önce bir Türkçe çeviri giriniz.');
    return;
  }

  addingToGlossary.value = true;
  try {
    const res = await addUnitsToGlossary(
      props.projectId,
      { ids: [unit.id] },
      singlePos.value,
      { translation, ...(draft.many.trim() ? { translationPlural: draft.many.trim() } : {}) },
    );
    if (res.added > 0) {
      const assigned = res.entries[0]?.pos ?? 'noun';
      notify('ok', `"${unit.msgid}" (${formatPos(assigned)}) olarak Sözlüğe eklendi.`);
      await refreshDetail(unit.id);
    } else if (res.skippedNotApproved > 0) {
      notify('error', NOT_APPROVED_NOTE);
    } else if (res.skipped > 0) {
      notify('ok', `"${unit.msgid}" Sözlükte zaten mevcut olduğu için korunarak atlandı.`);
    } else {
      notify('error', 'Sözlüğe eklenemedi.');
    }
  } catch (err) {
    notify('error', 'Sözlüğe ekleme başarısız: ' + String(err));
  } finally {
    addingToGlossary.value = false;
  }
}

async function addRowToGlossary(unit: Unit): Promise<void> {
  if (!props.projectId) return;
  const draft = draftOf(unit);
  const translation = (draft.one || unit.msgstr || '').trim();
  if (!translation) {
    notify('error', 'Sözlüğe eklemek için önce bir Türkçe çeviri giriniz.');
    return;
  }

  try {
    const res = await addUnitsToGlossary(
      props.projectId,
      { ids: [unit.id] },
      'auto',
      {
        translation,
        ...((draft.many || unit.msgstrPlural || '').trim()
          ? { translationPlural: (draft.many || unit.msgstrPlural || '').trim() }
          : {}),
      },
    );
    if (res.added > 0) {
      const assigned = res.entries[0]?.pos ?? 'noun';
      notify('ok', `"${unit.msgid}" (${formatPos(assigned)}) olarak Sözlüğe eklendi.`);
      if (current.value?.id === unit.id) {
        await refreshDetail(unit.id);
      }
    } else if (res.skippedNotApproved > 0) {
      notify('error', NOT_APPROVED_NOTE);
    } else if (res.skipped > 0) {
      notify('ok', `"${unit.msgid}" Sözlükte zaten mevcut olduğu için korunarak atlandı.`);
    } else if (res.empty > 0) {
      notify('error', 'Çeviri boş olduğu için Sözlüğe eklenmedi.');
    } else {
      notify('error', 'Sözlüğe eklenemedi.');
    }
  } catch (err) {
    notify('error', 'Sözlüğe ekleme başarısız: ' + String(err));
  }
}

function applyGlossaryTerm(term: GlossarySuggestion): void {
  const unit = current.value;
  if (!unit) return;
  setDraft(unit, 'one', term.translation);
  if (term.translationPlural && unit.msgidPlural) {
    setDraft(unit, 'many', term.translationPlural);
  }
  notify('ok', `"${term.translation}" çeviri kutusuna aktarıldı.`);
}

/** The enabled AI tools. With more than one, the inspector offers a picker. */
const tools = ref<AiAgent[]>([]);
const aiTool = ref('');

async function loadTools(): Promise<void> {
  try {
    tools.value = await enabledAgents();
  } catch {
    tools.value = [];
  }
  if (!tools.value.some((agent) => agent.id === aiTool.value)) {
    const preferred = tools.value.find((agent) => agent.id === props.activeEngine);
    aiTool.value = (preferred ?? tools.value[0])?.id ?? '';
  }
}

/** The chosen tool and the model it is configured with. */
function chosenTool(): { engine: string | undefined; model: string | undefined } {
  const agent = tools.value.find((candidate) => candidate.id === aiTool.value);
  const model = agent?.model?.trim() || agent?.defaultModel?.trim() || undefined;
  return { engine: agent?.id ?? props.activeEngine, model };
}

const proposingAi = ref(false);
/** A proposal is for one row; it carries the id it was requested for. */
const storedProposal = ref<{ unitId: number; proposal: SingleProposal } | null>(null);
/** What the inspector shows: the stored proposal, only while its row is current. */
const singleAiProposal = computed(() =>
  storedProposal.value && storedProposal.value.unitId === current.value?.id
    ? storedProposal.value.proposal
    : null,
);
const aiTicket = createTicket();

// Moving on abandons the request: its reply is for a row no longer shown.
watch(cursor, () => {
  caret.reset();
  aiTicket.next();
  proposingAi.value = false;
  storedProposal.value = null;
});

async function requestSingleAi(): Promise<void> {
  const unit = current.value;
  if (!unit) return;
  const unitId = unit.id;
  const mine = aiTicket.next();
  proposingAi.value = true;
  storedProposal.value = null;
  try {
    // The developer note (`#.`) belongs to the model's question. The inspector's
    // detail has it; when that has not arrived yet it is fetched, never skipped.
    let comments = detail.value && current.value?.id === unitId ? detail.value.extractedComments : undefined;
    if (comments === undefined) {
      comments = await unitDetail(unitId).then((d) => d.extractedComments, () => null);
    }
    // A failed job carries an error string: it is thrown here and shown below as
    // an error toast, never as "no match" (that is a proposal with a `reason`).
    const { engine, model } = chosenTool();
    const proposal = await requestSingleProposal(props.projectPath, { ...unit, comments }, engine, model);
    // Discard a reply whose row is no longer current, or that a newer request overtook.
    if (!aiTicket.isCurrent(mine) || current.value?.id !== unitId) return;
    storedProposal.value = { unitId, proposal };
    notify('ok', 'AI çeviri önerisi alındı.');
  } catch (err) {
    if (aiTicket.isCurrent(mine)) notify('error', 'AI önerisi alınamadı: ' + String(err));
  } finally {
    if (aiTicket.isCurrent(mine)) proposingAi.value = false;
  }
}

function applyAiSuggestion(andApprove = false): void {
  const unit = current.value;
  const stored = storedProposal.value;
  // Refuse a proposal that was requested for another row.
  if (!unit || !stored || stored.unitId !== unit.id) return;
  const proposal = stored.proposal;
  if (!proposal.translation) return;

  setDraft(unit, 'one', proposal.translation);
  if (proposal.translationPlural && unit.msgidPlural) {
    setDraft(unit, 'many', proposal.translationPlural);
  }

  if (andApprove) {
    void approve(true);
  } else {
    notify('ok', 'Öneri çeviri kutusuna aktarıldı.');
  }
}

function applyAiMemory(memory: AiMemorySuggestion): void {
  const unit = current.value;
  if (!unit) return;
  setDraft(unit, 'one', memory.translation);
  if (memory.translationPlural && unit.msgidPlural) {
    setDraft(unit, 'many', memory.translationPlural);
  }
  notify('ok', 'AI Hafızası’ndaki çeviri kutuya aktarıldı.');
}

function applyTmSuggestion(sug: TmSuggestion): void {
  const unit = current.value;
  if (!unit) return;
  setDraft(unit, 'one', sug.translation);
  if (sug.translationPlural && unit.msgidPlural) {
    setDraft(unit, 'many', sug.translationPlural);
  }
  notify('ok', `Öneri aktarıldı (${sug.similarity === 100 ? '%100 Eşleşme' : `%${sug.similarity} Benzer`}).`);
}

const draftOf = (unit: Unit): Draft =>
  drafts.value.get(unit.id) ?? {
    one: unit.msgstr ?? '',
    many: unit.msgstrPlural ?? '',
    baseOne: unit.msgstr ?? '',
    baseMany: unit.msgstrPlural ?? '',
  };

function setDraft(unit: Unit, part: 'one' | 'many', value: string): void {
  const next = { ...draftOf(unit), [part]: value };
  const map = new Map(drafts.value);
  // Typing back to what is stored leaves nothing unsaved to protect.
  if (next.one === (unit.msgstr ?? '') && next.many === (unit.msgstrPlural ?? '')) map.delete(unit.id);
  else map.set(unit.id, next);
  drafts.value = map;
}

/** How many rows hold edits that are not saved. */
const dirtyCount = (): number => props.units.filter((u) => drafts.value.has(u.id)).length;

function discardDrafts(): void {
  drafts.value = new Map();
}

defineExpose({ dirtyCount, discardDrafts });

/** What a save sends: the plural half only where the source has one. */
function editOf(unit: Unit): { msgstr: string; msgstrPlural?: string } {
  const draft = draftOf(unit);
  return unit.msgidPlural === null
    ? { msgstr: draft.one }
    : { msgstr: draft.one, msgstrPlural: draft.many };
}

function clearDraft(unit: Unit): void {
  const next = new Map(drafts.value);
  next.delete(unit.id);
  drafts.value = next;
}

function move(delta: number): void {
  const next = cursor.value + delta;
  // Past the end of a page, ask for the next one.
  if (next >= props.units.length) {
    emit('page');
    return;
  }
  cursor.value = Math.max(next, 0);
  scrollIntoView(cursor.value);
}

// Land on the next row still needing attention, not on whatever slid into this
// index; otherwise holding Enter approves the wrong strings.
function advance(): void {
  const next = props.units.findIndex((unit, index) => index > cursor.value && unit.state !== 'ok');
  if (next >= 0) {
    cursor.value = next;
    scrollIntoView(cursor.value);
    return;
  }
  move(1);
}

/** Let the browser decide how far to scroll; rows are no longer a fixed size. */
function scrollIntoView(index: number): void {
  rowEls.value[index]?.scrollIntoView({ block: 'nearest' });
}

/** `e` puts the caret in the panel's box; there is nowhere else to type. */
async function startEdit(): Promise<void> {
  if (!current.value) return;
  await nextTick();
  editor.value?.focus();
  editor.value?.select();
}

function cancelEdit(): void {
  if (current.value) clearDraft(current.value);
  editor.value?.blur();
}

/** A save / approve / reject request is in flight: a second one for the same unit must wait. */
const acting = ref(false);

/**
 * Empty a unit and move on. Rejecting is not a state: the unit returns to
 * untranslated and the next AI run picks it up.
 */
async function reject(): Promise<void> {
  const unit = current.value;
  if (!unit || acting.value) return;

  acting.value = true;
  try {
    const { unit: saved } = await saveUnit(unit.id, { msgstr: '', msgstrPlural: '' });
    notify('ok', 'Reddedildi');
    clearDraft(unit);
    editing.value = false;
    emit('changed', saved);
    advance();
  } finally {
    acting.value = false;
  }
}

/**
 * "Temizle" on a row: empty its translation so it returns to untranslated. The
 * same server action as Reddet, but on the row clicked rather than the cursor.
 */
async function clearRow(unit: Unit): Promise<void> {
  if (acting.value) return;
  acting.value = true;
  try {
    const { unit: saved } = await saveUnit(unit.id, { msgstr: '', msgstrPlural: '' });
    clearDraft(unit);
    notify('ok', 'Çeviri temizlendi');
    emit('changed', saved);
  } finally {
    acting.value = false;
  }
}

/**
 * Save what is in the box and settle the row.
 *
 * The checks run on the server against what is actually saved, never against
 * `unit.failures` — that describes the stored translation, so an edit that
 * fixes a blocked string would be refused on the strength of the string it
 * replaced. A refused save answers 200 with the failures, so the outcome is in
 * the body, and the cursor stays put for the owner to try again.
 */
async function approve(withEdit: boolean): Promise<void> {
  const unit = current.value;
  if (!unit || acting.value) return;

  acting.value = true;
  try {
    const { unit: saved, blocked } = await saveUnit(unit.id, withEdit ? editOf(unit) : {}, true);
    emit('changed', saved);

    if (blocked?.length) {
      notify('error', `Onaylanmadı: ${blocked[0]!.message}`);
      return;
    }

    notify('ok', 'Onaylandı');
    clearDraft(unit);
    editing.value = false;
    advance();
  } finally {
    acting.value = false;
  }
}

function chooseCandidate(position: number): void {
  const unit = current.value;
  const candidate = unit?.candidates[position];
  if (unit && candidate) setDraft(unit, 'one', candidate.translation);
}

function togglePick(): void {
  const unit = current.value;
  if (unit) setPicked(unit.id, !pickedSet.value.has(unit.id));
}

/**
 * Record that this check is deliberately not met here, then save again so the
 * unit is re-judged without it.
 *
 * The reason is asked for rather than assumed. A check the owner overrides is
 * either wrong about this string or wrong in general, and the note is what
 * tells those apart later. Asked in the page: Electron has no `window.prompt`.
 */
const skipTarget = ref<{ unit: Unit; rule: string } | null>(null);
const skipReason = ref('');
const skipSaving = ref(false);
const skipEditor = ref<HTMLTextAreaElement | null>(null);

async function skipCheck(unit: Unit, rule: string): Promise<void> {
  skipTarget.value = { unit, rule };
  skipReason.value = '';
  await nextTick();
  skipEditor.value?.focus();
}

function cancelSkip(): void {
  skipTarget.value = null;
}

async function confirmSkip(): Promise<void> {
  const target = skipTarget.value;
  const reason = skipReason.value.trim();
  if (!target || !reason || skipSaving.value) return;

  skipSaving.value = true;
  try {
    await overrideCheck(target.unit.id, target.rule, reason);
    const { unit: saved } = await saveUnit(target.unit.id, {});
    skipTarget.value = null;
    emit('changed', saved);
  } catch {
    // The corner message already says why; the dialog stays so the reason is not lost.
  } finally {
    skipSaving.value = false;
  }
}

/** Put the source into the translation boxes, invisible characters and all. */
function copySource(): void {
  const unit = current.value;
  if (!unit) return;
  setDraft(unit, 'one', unit.msgid);
  if (unit.msgidPlural !== null) setDraft(unit, 'many', unit.msgidPlural);
}

/** A source marker was clicked: insert what it stands for into the open row's translation. */
function insertIntoTranslation(raw: string): void {
  const unit = current.value;
  if (!unit || !raw) return;
  void caret.insert(
    raw,
    (key) => draftOf(unit)[key],
    (key, value) => setDraft(unit, key, value),
  );
}

/** Keep the edit without settling the row — the string stays where it is. */
async function saveOnly(): Promise<void> {
  const unit = current.value;
  if (!unit || acting.value) return;

  acting.value = true;
  try {
    const { unit: saved, blocked } = await saveUnit(unit.id, editOf(unit));
    if (blocked?.length) notify('error', `Kaydedildi ama onaylanmadı: ${blocked[0]!.message}`);
    else notify('ok', 'Kaydedildi');
    clearDraft(unit);
    emit('changed', saved);
  } finally {
    acting.value = false;
  }
}

/** Anything that takes the keyboard for itself: shortcuts must not reach past it. */
const OWN_KEYS =
  'select, textarea, input, [contenteditable=""], [contenteditable="true"], [role="dialog"], [aria-modal="true"]';

function onKey(event: KeyboardEvent): void {
  // A modal dialog owns every key, whatever has the focus.
  if (document.querySelector('[role="dialog"][aria-modal="true"], [aria-modal="true"]')) return;

  // The freeze overlay is up or rows are loading: no shortcut may act on them.
  if (props.busy) return;

  // Holding an action key must not repeat the action (Enter inside the box still types).
  const actionRepeat =
    event.repeat &&
    ((event.key === 'Enter' && (!editing.value || event.ctrlKey || event.metaKey || event.shiftKey)) ||
      event.key === 'R');
  if (actionRepeat) {
    event.preventDefault();
    return;
  }

  // While the caret is in the box, only the combinations survive: everything
  // else is someone typing a translation.
  if (editing.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void approve(true);
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      void reject();
    } else if (
      (event.ctrlKey || event.metaKey) &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    ) {
      event.preventDefault();
      move(event.key === 'ArrowDown' ? 1 : -1);
    }
    return;
  }

  // The review box is handled above; any other control keeps its own keys.
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(OWN_KEYS)) return;
  // A focused button keeps Enter and Space, which activate it; the rest still work.
  if (target?.closest('button') && (event.key === 'Enter' || event.key === ' ')) return;
  // The rows are about to be replaced; acting on them would act on the wrong ones.
  if (props.busy) return;
  // Ctrl+R is a reload, not a reject; only Enter takes a modifier below.
  if (event.altKey || ((event.ctrlKey || event.metaKey) && event.key !== 'Enter' && !event.key.startsWith('Arrow'))) return;

  // Ctrl+arrow moves the cursor even while a modifier is held, so a run of
  // approvals never needs the hand to leave Ctrl.
  if ((event.ctrlKey || event.metaKey) && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    move(event.key === 'ArrowDown' ? 1 : -1);
    return;
  }

  switch (event.key) {
    case 'j':
    case 'ArrowDown':
      event.preventDefault();
      move(1);
      break;
    case 'k':
    case 'ArrowUp':
      event.preventDefault();
      move(-1);
      break;
    case 'Enter':
      event.preventDefault();
      if (event.shiftKey) void reject();
      else void approve(event.ctrlKey || event.metaKey || drafts.value.has(current.value?.id ?? -1));
      break;
    case 'e':
      event.preventDefault();
      void startEdit();
      break;
    case 'R':
      // Shift+R only: a bare `r` is too easy to hit and this clears the translation.
      if (!event.shiftKey) break;
      event.preventDefault();
      void reject();
      break;
    case 'x':
      event.preventDefault();
      togglePick();
      break;
    default:
      if (/^[1-9]$/.test(event.key)) {
        event.preventDefault();
        chooseCandidate(Number(event.key) - 1);
      }
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKey);
  void loadTools();
});
onUnmounted(() => window.removeEventListener('keydown', onKey));

watch(
  () => props.units,
  (rows) => {
    cursor.value = 0;
    if (drafts.value.size === 0) return;

    // Settle drafts against the fresh rows. The owner's edit wins: a draft whose
    // row changed underneath it is kept and overwrites the stored text when
    // saved (owner decision). It is rebased on the fresh text, and dropped only
    // when it now says exactly what is stored, since nothing is left to save.
    const byId = new Map(rows.map((u) => [u.id, u]));
    const kept = new Map<number, Draft>();
    let gone = 0;
    let changed = false;
    for (const [id, draft] of drafts.value) {
      const row = byId.get(id);
      if (!row) {
        gone += 1;
        continue;
      }
      const storedOne = row.msgstr ?? '';
      const storedMany = row.msgstrPlural ?? '';
      if (draft.one === storedOne && draft.many === storedMany) {
        changed = true;
        continue;
      }
      if (storedOne !== draft.baseOne || storedMany !== draft.baseMany) {
        changed = true;
        kept.set(id, { ...draft, baseOne: storedOne, baseMany: storedMany });
      } else kept.set(id, draft);
    }
    if (gone === 0 && !changed) return;
    drafts.value = kept;
    if (gone > 0) notify('error', `${gone.toLocaleString('tr')} kaydedilmemiş taslak, satırlar yenilendiği için atıldı.`);
  },
);
</script>

<template>
  <div class="review">
    <!-- A table, because this is tabular. Positioned boxes at a fixed height
         overlap as soon as a string runs past one line. -->
    <div class="queue review-table-area">
      <Legend />
      <table class="grid">
        <thead>
          <tr>
            <th style="width: 36px; text-align: center;">
              <input
                ref="selectAllCheckbox"
                class="pick"
                type="checkbox"
                :checked="allPickedOnPage"
                :indeterminate.prop="somePickedOnPage"
                title="Sayfadaki tüm satırları seç / seçimi kaldır"
                aria-label="Sayfadaki tümünü seç"
                @change="toggleSelectAll(($event.target as HTMLInputElement).checked)"
              />
            </th>
            <th style="width: 100px;">Durum</th>
            <th style="width: 44%;">Kaynak</th>
            <th>Çeviri</th>
            <th style="width: 118px;">İşlemler</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(unit, index) in units"
            :key="unit.id"
            :ref="(el) => { if (el) rowEls[index] = el as HTMLElement }"
            :class="{
              active: index === cursor,
              on: index === cursor,
              blocked: isBlocked(unit),
              settled: unit.state === 'ok',
              picked: pickedSet.has(unit.id),
            }"
            @click="cursor = index"
          >
            <td style="text-align: center;">
              <input
                class="pick"
                type="checkbox"
                :checked="pickedSet.has(unit.id)"
                :aria-label="`Seç: ${unit.msgid.slice(0, 40)}`"
                @click.stop
                @change="setPicked(unit.id, ($event.target as HTMLInputElement).checked)"
              />
            </td>
            <td class="state">
              <span v-if="unit.state === 'ok'" class="status-pill ok">Onaylı</span>
              <span v-else-if="isBlocked(unit)" class="status-pill blocked">Bloklandı</span>
              <span v-else-if="unit.state === 'review' && unit.suggestion === 'fuzzy'" class="status-pill waiting" title="wp.org’da fuzzy olarak bekliyor">Fuzzy</span>
              <span v-else-if="unit.state === 'review'" class="status-pill waiting">Bekliyor</span>
              <span v-else class="status-pill untranslated">Boş</span>
            </td>
            <td>
              <div v-if="unit.msgctxt" class="ctxt-line" :title="`Bağlam (msgctxt): ${unit.msgctxt}`">
                <span class="muted">bağlam:</span> <Reveal :value="unit.msgctxt" />
              </div>
              <div class="clamp">
                <Reveal :value="unit.msgid" :clickable="index === cursor" @insert="insertIntoTranslation" />
              </div>
            </td>
            <td>
              <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 6px;">
                <div style="flex: 1; min-width: 0;">
                  <div v-if="unit.candidates.length" class="clamp candidates">
                    <span
                      v-for="(candidate, i) in unit.candidates"
                      :key="candidate.tag"
                      class="chip-btn"
                      style="margin-right: 6px;"
                      @click.stop="chooseCandidate(i)"
                    >
                      <kbd>{{ i + 1 }}</kbd> {{ candidate.translation }}
                      <em>{{ candidate.tag }}</em>
                    </span>
                  </div>
                  <!-- What Enter would approve, shown with or without candidates. -->
                  <div v-if="draftOf(unit).one || !unit.candidates.length" class="clamp">
                    <span v-if="unit.provenance" :class="['status-pill', 'prov', unit.provenance]" :title="provenanceOf(unit).hint">{{ provenanceOf(unit).label }}</span>
                    <Reveal :value="draftOf(unit).one" />
                  </div>
                  <div v-if="unit.msgidPlural !== null && draftOf(unit).many" class="clamp plural-line">
                    <span class="muted">çoğul:</span> <Reveal :value="draftOf(unit).many" />
                  </div>
                  <div v-if="unit.failures.length > 0" style="font-size: 11px; color: #f87171; margin-top: 3px;">
                    ⚠️ {{ unit.failures[0]?.message }}
                  </div>
                  <div
                    v-else-if="unit.warnings.length > 0"
                    class="row-warning"
                    :title="unit.warnings.map((w) => w.message).join('\n')"
                  >
                    💡 {{ unit.warnings.length === 1 ? unit.warnings[0]?.rule : unit.warnings.length + ' uyarı' }}
                  </div>
                </div>
              </div>
            </td>
            <td class="row-actions" style="white-space: nowrap;">
              <div style="display: flex; flex-direction: column; gap: 4px; align-items: stretch;">
                <button
                  class="btn"
                  style="padding: 2px 8px; font-size: 11px; justify-content: center;"
                  :title="addTitle(unit)"
                  :disabled="busy || unit.state !== 'ok'"
                  @click.stop="addRowToGlossary(unit)"
                >
                  Sözlüğe ekle
                </button>
                <button
                  class="btn"
                  style="padding: 2px 8px; font-size: 11px; justify-content: center; color: #f87171; border-color: rgba(239, 68, 68, 0.4);"
                  title="Çeviriyi sil; satır çevrilmemiş duruma döner"
                  :disabled="busy || unit.state === 'untranslated'"
                  @click.stop="clearRow(unit)"
                >
                  Temizle
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Right Inspector Panel -->
    <aside v-if="current" class="detail inspector-panel">
      <div class="inspector-header">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 13px; font-weight: 700; color: #fff;">
            Dizge Detayı #{{ current.id }}
          </span>
          <span v-if="current.state === 'ok'" class="status-pill ok" style="font-size: 10px;">Onaylı</span>
          <span v-else-if="isBlocked(current)" class="status-pill blocked" style="font-size: 10px;">Bloklandı</span>
          <span v-else-if="current.state === 'review' && current.suggestion === 'fuzzy'" class="status-pill waiting" style="font-size: 10px;">Fuzzy</span>
          <span v-else-if="current.state === 'review'" class="status-pill waiting" style="font-size: 10px;">Bekliyor</span>
          <span v-else class="status-pill untranslated" style="font-size: 10px;">Boş</span>
          <span
            v-if="current.provenance"
            :class="['status-pill', 'prov', current.provenance]"
            style="font-size: 10px;"
            :title="provenanceOf(current).hint"
          >{{ provenanceOf(current).label }}</span>
        </div>
        <div style="display: flex; gap: 6px;">
          <button class="btn" style="padding: 2px 8px; font-size: 11px;" title="Önceki satır (Ctrl+↑ veya K)" @click="move(-1)">↑</button>
          <button class="btn" style="padding: 2px 8px; font-size: 11px;" title="Sonraki satır (Ctrl+↓ veya J)" @click="move(1)">↓</button>
        </div>
      </div>

      <div class="inspector-content">
        <!-- Quality check failures / Blocked alerts -->
        <div v-if="current.failures.length > 0" class="alert-danger-box">
          <div v-for="failure in current.failures" :key="failure.rule" style="display: flex; flex-direction: column; gap: 6px;">
            <div style="font-size: 12px; font-weight: 700; color: #f87171; display: flex; justify-content: space-between; align-items: center;">
              <span>⛔ Kalite Kontrolü: {{ failure.rule }}</span>
              <span class="status-pill blocked">Bloklandı</span>
            </div>
            <div style="font-size: 12px; color: #cbd5e1; line-height: 1.4;">
              {{ failure.message }}
            </div>
            <button
              class="btn"
              style="align-self: flex-start; margin-top: 4px; font-size: 11px; padding: 3px 8px; border-color: rgba(239, 68, 68, 0.4); color: #fca5a5;"
              @click="skipCheck(current!, failure.rule)"
            >
              Bu kuralı bu dizgede atla (İstisna ekle)...
            </button>
          </div>
        </div>

        <!-- Warnings: informational, never block anything and need no exception -->
        <div v-if="current.warnings.length > 0" class="warning-box" data-testid="warnings">
          <div v-for="warning in current.warnings" :key="warning.rule + warning.message" style="display: flex; flex-direction: column; gap: 2px;">
            <div style="font-size: 12px; font-weight: 700; color: var(--text-amber);">
              💡 Uyarı: {{ warning.rule }}
            </div>
            <div style="font-size: 12px; color: var(--text-muted); line-height: 1.4;">
              {{ warning.message }}
            </div>
          </div>
        </div>

        <!-- English Source Box -->
        <div>
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center;">
            <span>İngilizce Kaynak</span>
            <button class="btn" style="padding: 2px 7px; font-size: 10px;" title="Kaynağı çeviri alanına kopyala" @click="copySource">
              Kopyala
            </button>
          </div>
          <div class="box-block">
            <Reveal :value="current.msgid" clickable @insert="insertIntoTranslation" />
          </div>
        </div>

        <!-- Disambiguating context: the same words mean different things under another msgctxt. -->
        <div v-if="current.msgctxt">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px;">
            <span>Bağlam (msgctxt)</span>
          </div>
          <div class="box-block">
            <Reveal :value="current.msgctxt" />
          </div>
        </div>

        <!-- Plural Source Box if applicable -->
        <div v-if="current.msgidPlural">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px;">
            <span>İngilizce Kaynak (Çoğul)</span>
          </div>
          <div class="box-block">
            <Reveal :value="current.msgidPlural" clickable @insert="insertIntoTranslation" />
          </div>
        </div>

        <div v-if="upstreamNote" class="muted" style="font-size: 12px;">{{ upstreamNote }}</div>

        <!-- What wp.org has for this string, when it is not what is here now. -->
        <div v-if="upstreamText" data-testid="upstream-text">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px;">
            <span>wp.org’daki Çeviri</span>
          </div>
          <div class="box-block">
            <Reveal :value="upstreamText.one" />
            <div v-if="upstreamText.many" class="plural-line">
              <span class="muted">çoğul:</span> <Reveal :value="upstreamText.many" />
            </div>
          </div>
        </div>

        <!-- Source Context & Metadata -->
        <div v-if="detail && (detail.usageSurface || detail.extractedComments || detail.refs)" class="box-block" style="font-size: 12px;">
          <dl style="margin: 0; display: flex; flex-direction: column; gap: 6px;">
            <div v-if="detail.usageSurface" style="display: flex; align-items: center; gap: 6px;">
              <dt style="font-weight: 700; color: var(--text-subtle); margin: 0;">Kullanım Yeri:</dt>
              <dd style="margin: 0;"><span class="status-pill source" style="font-size: 10px;">{{ detail.usageSurface }}</span></dd>
            </div>
            <div v-if="detail.extractedComments">
              <dt style="font-weight: 700; color: var(--text-subtle); margin: 0;">Geliştirici Notu:</dt>
              <dd style="margin: 2px 0 0; color: var(--text-main); font-weight: 500;">{{ detail.extractedComments }}</dd>
            </div>
            <div v-if="detail.refs">
              <dt style="font-weight: 700; color: var(--text-subtle); margin: 0;">Dosya Konumu:</dt>
              <dd style="margin: 2px 0 0; color: var(--text-muted); font-family: monospace; font-size: 11px; word-break: break-all;">{{ detail.refs }}</dd>
            </div>
          </dl>
        </div>

        <!-- Single-entry On-Demand AI Suggestion -->
        <div style="background: rgba(230, 126, 34, 0.08); border: 1px solid rgba(230, 126, 34, 0.3); border-radius: 6px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;">
          <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px;">
            <span style="font-size: 12px; font-weight: 700; color: #f39c12; display: flex; align-items: center; gap: 5px;">
              ✨ AI ile çevir
            </span>
            <!-- Only when more than one tool is enabled. -->
            <select
              v-if="tools.length > 1"
              v-model="aiTool"
              class="btn"
              style="padding: 3px 6px; font-size: 11px; max-width: 100%; min-width: 0;"
              aria-label="AI aracı"
              title="Hangi AI aracıyla çevrilsin"
            >
              <option v-for="agent in tools" :key="agent.id" :value="agent.id">
                {{ agent.name }} · {{ agent.model || agent.defaultModel }}
              </option>
            </select>
            <button
              class="btn primary"
              style="padding: 4px 10px; font-size: 11px;"
              :disabled="proposingAi"
              @click="requestSingleAi"
            >
              {{ proposingAi ? 'Öneri İsteniyor…' : 'AI ile çevir' }}
            </button>
          </div>

          <div
            v-if="singleAiProposal"
            style="display: flex; flex-direction: column; gap: 6px; background: var(--bg-base); padding: 10px 12px; border-radius: 4px; border: 1px solid var(--border-default);"
          >
            <div style="font-size: 11px; color: var(--text-subtle); display: flex; justify-content: space-between;">
              <span v-if="singleAiProposal.from">Kaynak: <b style="color: #fff;">{{ singleAiProposal.from === 'glossary' ? 'Sözlük / Terim Bankası' : singleAiProposal.from === 'memory' ? 'AI Hafızası' : 'Model' }}</b></span>
              <span v-else>Karşılık bulunamadı</span>
              <span v-if="singleAiProposal.translation" style="color: #34d399; font-weight: 600;">✓ Kalite Kontrolü Geçti</span>
              <span v-else style="color: #f87171; font-weight: 600;">{{ singleAiProposal.reason ?? 'Öneri yok' }}</span>
            </div>

            <div v-if="singleAiProposal.translation" style="font-size: 13px; font-weight: 600; color: #fff;">
              {{ singleAiProposal.translation }}
            </div>

            <div v-if="singleAiProposal.translationPlural" style="font-size: 12px; color: var(--text-muted);">
              Çoğul: {{ singleAiProposal.translationPlural }}
            </div>

            <div v-if="singleAiProposal.translation" style="display: flex; gap: 6px; margin-top: 6px;">
              <button
                class="btn"
                style="flex: 1; padding: 5px 10px; font-size: 11px; justify-content: center; background: rgba(39, 174, 96, 0.2); border-color: rgba(39, 174, 96, 0.4); color: #34d399;"
                @click="applyAiSuggestion(true)"
              >
                ⚡ Doğrudan Kaydet & Onayla
              </button>
              <button
                class="btn"
                style="padding: 5px 10px; font-size: 11px;"
                @click="applyAiSuggestion(false)"
              >
                Kutuya Aktar
              </button>
            </div>
          </div>
        </div>

        <!-- Turkish Translation Textarea(s) -->
        <div>
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center;">
            <span>{{ current.msgidPlural ? 'Türkçe Çeviri (Tekil)' : 'Türkçe Çeviri' }}</span>
          </div>
          <textarea
            :ref="setEditor"
            class="edit-area"
            :value="draftOf(current).one"
            rows="3"
            placeholder="Türkçe karşılığını yazın..."
            @focus="editing = true; caret.remember('one')"
            @blur="editing = false; caret.remember('one')"
            @input="setDraft(current!, 'one', ($event.target as HTMLTextAreaElement).value)"
          />
        </div>

        <div v-if="current.msgidPlural">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); margin-bottom: 6px;">
            <span>Türkçe Çeviri (Çoğul)</span>
          </div>
          <textarea
            :ref="bindMany"
            class="edit-area"
            :value="draftOf(current).many"
            rows="3"
            placeholder="Çoğul karşılığını yazın..."
            @focus="editing = true; caret.remember('many')"
            @blur="editing = false; caret.remember('many')"
            @input="setDraft(current!, 'many', ($event.target as HTMLTextAreaElement).value)"
          />
        </div>

        <!-- 3'LÜ BUTON BLOĞU (Hemen Çeviri Girilen Text Alanının Altında!) -->
        <div style="display: flex; gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--border-default); padding-top: 10px; margin-top: 2px;">
          <button
            class="btn"
            style="color: #f87171; border-color: rgba(239, 68, 68, 0.4);"
            title="Çeviriyi sil ve boşalt (Shift+Enter veya Shift+R)"
            :disabled="busy || acting"
            @click="reject"
          >
            Reddet (Shift+R)
          </button>
          <button
            class="btn"
            title="Dizgeyi onaylamadan yalnızca kaydet"
            :disabled="busy || acting"
            @click="saveOnly"
          >
            Kaydet
          </button>
          <button
            class="btn primary"
            style="flex: 1 1 auto; justify-content: center;"
            title="Kaydet ve onayla (Enter veya Ctrl+Enter)"
            :disabled="busy || acting"
            @click="approve(true)"
          >
            Kaydet & Onayla (Enter)
          </button>
        </div>

        <!-- Sözlüğe ekle: the owner's glossary, with a part of speech -->
        <div style="display: flex; gap: 6px; flex-wrap: wrap; align-items: center; background: rgba(255,255,255,0.03); padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border-default);">
          <span style="font-size: 11px; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Sözlüğe ekle:</span>
          <select v-model="singlePos" class="btn" style="padding: 4px 6px; font-size: 11px;">
            <option value="auto">✨ Otomatik Tür</option>
            <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
          </select>
          <button
            class="btn"
            style="flex: 1; font-size: 11px; padding: 4px 10px; justify-content: center;"
            :disabled="addingToGlossary || busy || current.state !== 'ok'"
            :title="current.state === 'ok' ? 'Bu dizgeyi ve çeviriyi Sözlüğe ekler (eskileri ezmez)' : NOT_APPROVED_NOTE"
            @click="addCurrentToGlossary"
          >
            📖 Bu çeviriyi Sözlüğe ekle
          </button>
        </div>

        <!-- Three separate suggestion lists; each entry applies to the editor with one click. -->

        <!-- 1. Sözlük: the owner's glossary and the official terms (pos IS NOT NULL) -->
        <div class="box-block suggestion-list" data-list="sozluk" style="display: flex; flex-direction: column; gap: 8px;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); display: flex; justify-content: space-between; align-items: center;">
            <span>📖 Sözlük</span>
            <span v-if="detail?.glossaryTerms?.length" class="status-pill ok" style="font-size: 10px; padding: 1px 6px;">
              {{ detail.glossaryTerms.length }} kayıt
            </span>
          </div>
          <div v-if="detail?.glossaryTerms && detail.glossaryTerms.length > 0" style="display: flex; flex-direction: column; gap: 6px;">
            <div
              v-for="gt in detail.glossaryTerms"
              :key="gt.id"
              class="suggestion-card"
              title="Tıklayarak çeviri kutusuna aktarın"
              @click="applyGlossaryTerm(gt)"
            >
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px;">
                <span class="status-pill ok" style="font-size: 10px; padding: 1px 7px; font-weight: 700;">
                  {{ formatPos(gt.pos ?? 'noun') }}
                </span>
                <span v-if="gt.tag" class="muted" style="font-size: 11px;">
                  {{ gt.tag }}
                </span>
              </div>
              <div v-if="gt.source !== current.msgid" class="muted" style="font-size: 11px; font-style: italic;" :title="gt.source">
                "{{ gt.source }}"
              </div>
              <div style="font-size: 13px; font-weight: 600; color: #fff;">
                {{ gt.translation }}
              </div>
              <div v-if="gt.translationPlural" style="font-size: 12px; color: var(--text-muted); margin-top: 2px;">
                Çoğul: {{ gt.translationPlural }}
              </div>
              <div v-if="gt.note" style="font-size: 11px; color: var(--text-subtle); margin-top: 3px; font-style: italic;">
                💬 {{ gt.note }}
              </div>
            </div>
          </div>
          <div v-else style="font-size: 12px; color: var(--text-subtle); padding: 4px 0;">
            Sözlükte eşleşen terim yok.
          </div>
        </div>

        <!-- 2. Terim Bankası: the read-only store of trusted projects (pos IS NULL, ignored rows excluded) -->
        <div class="box-block suggestion-list" data-list="termbank" style="display: flex; flex-direction: column; gap: 8px;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); display: flex; justify-content: space-between; align-items: center;">
            <span>💾 Terim Bankası</span>
            <span v-if="detail?.suggestions && detail.suggestions.length" class="status-pill ok" style="font-size: 10px; padding: 1px 6px;">
              {{ detail.suggestions.length }} eşleşme
            </span>
          </div>

          <!-- Alternatives to what the store filled in (number-key shortcut) -->
          <div v-if="current.candidates.length" style="display: flex; flex-wrap: wrap; gap: 6px;">
            <span
              v-for="(candidate, i) in current.candidates"
              :key="candidate.tag + candidate.translation"
              class="chip-btn"
              title="Tıkla ve çeviri kutusuna aktar"
              @click="chooseCandidate(i)"
            >
              <kbd style="background: rgba(0,0,0,0.3); padding: 1px 4px; border-radius: 3px;">{{ i + 1 }}</kbd>
              <b>{{ candidate.translation }}</b>
              <em style="color: var(--text-subtle); font-style: normal;">({{ candidate.tag }})</em>
            </span>
          </div>

          <div v-if="detail?.suggestions && detail.suggestions.length" style="display: flex; flex-direction: column; gap: 8px;">
            <div
              v-for="(sug, i) in detail.suggestions"
              :key="i"
              class="suggestion-card"
              title="Tıklayarak çeviri kutusuna aktarın"
              @click="applyTmSuggestion(sug)"
            >
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <span
                  class="status-pill"
                  :class="sug.similarity === 100 ? 'ok' : 'waiting'"
                  style="font-size: 10px; padding: 1px 7px; font-weight: 700;"
                >
                  {{ sug.similarity === 100 ? '✓ %100 Eşleşme' : `~ %${sug.similarity} Benzer` }}
                </span>
                <span v-if="sug.tag" class="muted" style="font-size: 11px;">
                  {{ sug.tag }}
                </span>
              </div>
              <div
                v-if="sug.source !== current.msgid"
                class="muted"
                style="font-size: 11px; margin-bottom: 3px; font-style: italic; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
                :title="sug.source"
              >
                "{{ sug.source }}"
              </div>
              <div style="font-size: 13px; font-weight: 600; color: #fff;">
                {{ sug.translation }}
              </div>
              <div v-if="sug.translationPlural" style="font-size: 12px; color: var(--text-muted); margin-top: 3px;">
                Çoğul: {{ sug.translationPlural }}
              </div>
            </div>
          </div>
          <div v-else-if="!current.candidates.length" style="font-size: 12px; color: var(--text-subtle); padding: 4px 0;">
            Terim Bankası’nda eşleşen kayıt yok.
          </div>
        </div>

        <!-- 3. AI Hafızası: what the model has already translated for this source -->
        <div class="box-block suggestion-list" data-list="aimemory" style="display: flex; flex-direction: column; gap: 8px;">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle); display: flex; justify-content: space-between; align-items: center;">
            <span>🧠 AI Hafızası</span>
            <span v-if="detail?.aiMemory && detail.aiMemory.length" class="status-pill ok" style="font-size: 10px; padding: 1px 6px;">
              {{ detail.aiMemory.length }} kayıt
            </span>
          </div>
          <div v-if="detail?.aiMemory && detail.aiMemory.length" style="display: flex; flex-direction: column; gap: 6px;">
            <div
              v-for="(memory, i) in detail.aiMemory"
              :key="i"
              class="suggestion-card"
              title="Tıklayarak çeviri kutusuna aktarın"
              @click="applyAiMemory(memory)"
            >
              <div v-if="memory.engine || memory.model" class="muted" style="font-size: 11px; margin-bottom: 3px;">
                {{ [memory.engine, memory.model].filter(Boolean).join(' · ') }}
              </div>
              <div style="font-size: 13px; font-weight: 600; color: #fff;">
                {{ memory.translation }}
              </div>
              <div v-if="memory.translationPlural" style="font-size: 12px; color: var(--text-muted); margin-top: 3px;">
                Çoğul: {{ memory.translationPlural }}
              </div>
            </div>
          </div>
          <div v-else style="font-size: 12px; color: var(--text-subtle); padding: 4px 0;">
            Bu kaynak için AI Hafızası’nda çeviri yok.
          </div>
        </div>
      </div>
    </aside>

    <!-- Asked in the page: Electron implements no window.prompt, so the old
         prompt() returned null and the button did nothing. -->
    <div v-if="skipTarget" class="backdrop" @click.self="cancelSkip">
      <div
        class="modal"
        style="max-width: 480px;"
        role="dialog"
        aria-modal="true"
        aria-labelledby="skip-title"
        tabindex="-1"
        @keydown.esc.stop.prevent="cancelSkip"
      >
        <h3 id="skip-title" style="font-size: 15px;">
          “{{ skipTarget.rule }}” kuralı bu dizgede neden atlanıyor?
        </h3>
        <textarea
          ref="skipEditor"
          v-model="skipReason"
          class="edit-area"
          rows="4"
          placeholder="Gerekçeyi yazın…"
          aria-label="Kuralı atlama gerekçesi"
          @keydown.enter.ctrl.prevent="confirmSkip"
        />
        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;">
          <button class="btn" @click="cancelSkip">Vazgeç</button>
          <button class="btn primary" :disabled="!skipReason.trim() || skipSaving" @click="confirmSkip">
            Kaydet
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
