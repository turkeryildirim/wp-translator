<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
  fetchAiSettings,
  fetchBrandNames,
  fetchWporgSettings,
  saveAiSettings,
  saveBrandNames,
  saveWporgSettings,
  verifyWporgSession,
  type AiAgent,
  type WporgSessionVerification,
} from './api.ts';
import { notify } from './notify.ts';

const agents = ref<AiAgent[]>([]);
const loading = ref(true);
const saving = ref(false);

const wporgCookie = ref('');
const verifyingWporg = ref(false);
const savingWporg = ref(false);
const wporgVerification = ref<WporgSessionVerification | null>(null);

const brandText = ref('');
const builtInBrands = ref<string[]>([]);
const savingBrands = ref(false);
// Saving before the list has arrived would store an empty one.
const brandsLoaded = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [aiRes, wporgRes, brandRes] = await Promise.all([fetchAiSettings(), fetchWporgSettings(), fetchBrandNames()]);
    agents.value = aiRes.agents;
    brandText.value = brandRes.names.join('\n');
    builtInBrands.value = brandRes.builtIn;
    brandsLoaded.value = true;
    wporgCookie.value = wporgRes.cookie;
    if (wporgCookie.value.trim()) {
      void runVerification(false);
    }
  } catch (err) {
    notify('error', 'Ayarlar yüklenemedi: ' + String(err));
  } finally {
    loading.value = false;
  }
}

async function runVerification(showToast = true): Promise<void> {
  verifyingWporg.value = true;
  try {
    const res = await verifyWporgSession(wporgCookie.value);
    wporgVerification.value = res;
    if (showToast) {
      if (res.valid) {
        notify('ok', `WordPress.org oturumu geçerli: ${res.displayName || res.username} (@${res.username})`);
      } else {
        notify('error', `Oturum geçersiz: ${res.error}`);
      }
    }
  } catch (err) {
    wporgVerification.value = { valid: false, error: String(err) };
    if (showToast) notify('error', 'Oturum doğrulanamadı: ' + String(err));
  } finally {
    verifyingWporg.value = false;
  }
}

async function handleSaveWporgCookie(): Promise<void> {
  savingWporg.value = true;
  try {
    await saveWporgSettings(wporgCookie.value);
    notify('ok', 'WordPress.org çerezi kaydedildi.');
    await runVerification(true);
  } catch (err) {
    notify('error', 'Çerez kaydedilemedi: ' + String(err));
  } finally {
    savingWporg.value = false;
  }
}

async function handleSaveBrands(): Promise<void> {
  savingBrands.value = true;
  try {
    const { names, respelled } = await saveBrandNames(brandText.value.split('\n'));
    brandText.value = names.join('\n');
    notify('ok', `Markalar kaydedildi.${respelled > 0 ? ` Sözlük’te ${respelled.toLocaleString('tr')} kaydın marka yazımı düzeltildi.` : ''}`);
  } catch (err) {
    notify('error', 'Markalar kaydedilemedi: ' + String(err));
  } finally {
    savingBrands.value = false;
  }
}

async function saveSettings(): Promise<void> {
  saving.value = true;
  try {
    const res = await saveAiSettings(agents.value);
    agents.value = res.agents;
    notify('ok', 'Genel ayarlar ve AI CLI yapılandırması başarıyla kaydedildi.');
  } catch (err) {
    notify('error', 'Ayarlar kaydedilemedi: ' + String(err));
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="page-layout">
    <div class="page-header">
      <div>
        <h1 class="page-title">Genel Ayarlar & Entegrasyonlar</h1>
        <p class="page-desc">
          WordPress.org doğrudan içe aktarma oturumunu ve yerel CLI AI çeviri motorlarını (Claude, Codex, OpenCode, Agy) yapılandırın.
        </p>
      </div>
      <button class="btn primary" :disabled="saving" @click="saveSettings">
        {{ saving ? 'Kaydediliyor…' : 'AI Ayarlarını Kaydet' }}
      </button>
    </div>

    <!-- WordPress.org Entegrasyonu -->
    <div class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div class="agent-card-header" style="border-bottom: 1px solid var(--border-default); padding-bottom: 12px; margin-bottom: 14px;">
        <div class="agent-name-wrap">
          <span style="font-size:24px;">🌐</span>
          <div>
            <div class="agent-name" style="font-size: 15px;">WordPress.org (GlotPress) Entegrasyonu</div>
            <div style="font-size:12px; color:var(--text-muted);">
              Çevirileri doğrudan translate.wordpress.org üzerine tek tıkla yüklemek ve onaylamak için oturum çerezini yapılandırın.
            </div>
          </div>
        </div>
        <div v-if="wporgVerification" style="display: flex; align-items: center; gap: 8px;">
          <span v-if="wporgVerification.valid" class="status-pill ok" style="font-size: 11px; padding: 3px 8px;">
            ✓ Bağlantı Aktif: {{ wporgVerification.displayName || wporgVerification.username }} (@{{ wporgVerification.username }})
          </span>
          <span v-else class="status-pill danger" style="font-size: 11px; padding: 3px 8px;">
            ✕ {{ wporgVerification.error || 'Oturum Geçersiz' }}
          </span>
        </div>
      </div>

      <div style="display: flex; flex-direction: column; gap: 12px;">
        <div>
          <label style="font-size:11px; font-weight:700; color:var(--text-subtle); text-transform:uppercase; display: block; margin-bottom: 6px;">
            Oturum Çerezleri (Cookies):
          </label>
          <textarea
            v-model="wporgCookie"
            class="search-input"
            rows="3"
            style="width: 100%; font-family: monospace; font-size: 12px; resize: vertical;"
            placeholder="wporg_logged_in=...; wporg_sec=...;"
          ></textarea>
          <p style="font-size: 11px; color: var(--text-subtle); margin-top: 4px; margin-bottom: 0;">
            Tarayıcınızda translate.wordpress.org açıkken kopyalayacağınız <code>wporg_logged_in</code> ve <code>wporg_sec</code> çerezlerini buraya yapıştırın.
          </p>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 10px;">
          <button
            class="btn"
            :disabled="verifyingWporg || !wporgCookie.trim()"
            @click="runVerification(true)"
          >
            <span v-if="verifyingWporg" class="inline-spinner" style="margin-right: 4px;"></span>
            <span v-else style="margin-right: 4px;">🔍</span>
            {{ verifyingWporg ? 'Kontrol Ediliyor…' : 'Oturumu Doğrula' }}
          </button>
          <button
            class="btn primary"
            :disabled="savingWporg"
            @click="handleSaveWporgCookie"
          >
            {{ savingWporg ? 'Kaydediliyor…' : 'Çerezi Kaydet' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Markalar -->
    <div class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div>
        <div class="agent-name" style="font-size: 15px;">Markalar</div>
        <div style="font-size:12px; color:var(--text-muted);">
          Sözlük küçük harfle tutulur; buradaki adlar çeviride yazdığınız gibi kalır (Slack, Rank Math). Her satıra bir marka yazın.
        </div>
      </div>
      <textarea
        v-model="brandText"
        class="search-input"
        rows="8"
        spellcheck="false"
        aria-label="Markalar"
        style="width: 100%; font-size: 13px; resize: vertical; max-height: 240px; overflow-y: auto;"
        :disabled="!brandsLoaded"
      ></textarea>
      <p style="font-size: 11px; color: var(--text-subtle); margin: 0;">
        Yeni eklediğiniz bir marka, Sözlük’teki mevcut kayıtlarda da düzeltilir. Çıkardığınız marka mevcut kayıtları değiştirmez.
        Her zaman korunanlar: {{ builtInBrands.join(', ') }}.
      </p>
      <div style="display: flex; justify-content: flex-end;">
        <button class="btn primary" :disabled="!brandsLoaded || savingBrands" @click="handleSaveBrands">
          {{ savingBrands ? 'Kaydediliyor…' : 'Markaları Kaydet' }}
        </button>
      </div>
    </div>

    <!-- AI CLI Agents -->
    <h2 style="font-size: 16px; font-weight: 700; margin-bottom: 12px; color: #fff;">Yerel AI CLI Çeviri Motorları</h2>
    <div class="settings-grid">
      <div v-for="agent in agents" :key="agent.id" class="agent-card">
        <div class="agent-card-header">
          <div class="agent-name-wrap">
            <span style="font-size:20px;">{{ agent.icon }}</span>
            <div>
              <div class="agent-name">{{ agent.name }}</div>
              <div style="font-size:11px; color:var(--text-muted);">Komut: <code>{{ agent.command }}</code></div>
            </div>
          </div>
          <label class="toggle-switch">
            <input v-model="agent.enabled" type="checkbox" />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div>
          <label style="font-size:11px; font-weight:700; color:var(--text-subtle); text-transform:uppercase;">Model Adı (Opsiyonel):</label>
          <input
            v-model="agent.model"
            class="search-input"
            style="margin-top:4px;"
            :placeholder="`Varsayılan: ${agent.defaultModel}`"
            :disabled="!agent.enabled"
          />
        </div>

        <div>
          <label style="font-size:11px; font-weight:700; color:var(--text-subtle); text-transform:uppercase;">Eşzamanlı worker:</label>
          <input
            v-model.number="agent.lanes"
            type="number"
            min="1"
            max="10"
            step="1"
            class="search-input"
            style="margin-top:4px;"
            :disabled="!agent.enabled"
          />
          <p style="font-size: 11px; color: var(--text-subtle); margin-top: 4px; margin-bottom: 0;">
            Daha çok worker kotayı daha hızlı tüketir; her biri ayrı bir CLI süreci açar.
          </p>
        </div>

        <div>
          <label style="font-size:11px; font-weight:700; color:var(--text-subtle); text-transform:uppercase;">Çalıştırılan Komut (elle denemek için):</label>
          <div class="bash-snippet">{{ agent.sample?.line ?? agent.command }}</div>
        </div>
      </div>
    </div>
  </div>
</template>
