import express from 'express';
import { adminDb } from './firebaseAdmin';
import { requireEditorOrAdmin } from './auth';

export interface SyncRegistryData {
  featuresVersion: number;
  featuresUpdatedAt: string;
  rasterVersion: number;
  rasterUpdatedAt: string;
  communesVersion: number;
  communesUpdatedAt: string;
  configsVersion: number;
  configsUpdatedAt: string;
  aliasesVersion: number;
  aliasesUpdatedAt: string;
}

export type SyncVersionType = 'features' | 'raster' | 'configs' | 'aliases' | 'communes';
type SyncChangeHandler = (prev: SyncRegistryData | null, next: SyncRegistryData) => void;

function createDefaultSyncRegistry(now: string = new Date().toISOString()): SyncRegistryData {
  return {
    featuresVersion: 1,
    featuresUpdatedAt: now,
    rasterVersion: 1,
    rasterUpdatedAt: now,
    communesVersion: 1,
    communesUpdatedAt: now,
    configsVersion: 1,
    configsUpdatedAt: now,
    aliasesVersion: 1,
    aliasesUpdatedAt: now,
  };
}

function normalizeRegistryData(data: any): SyncRegistryData {
  const now = new Date().toISOString();
  return {
    featuresVersion: Number(data?.featuresVersion) || 1,
    featuresUpdatedAt: data?.featuresUpdatedAt || now,
    rasterVersion: Number(data?.rasterVersion) || 1,
    rasterUpdatedAt: data?.rasterUpdatedAt || now,
    communesVersion: Number(data?.communesVersion) || 1,
    communesUpdatedAt: data?.communesUpdatedAt || now,
    configsVersion: Number(data?.configsVersion) || 1,
    configsUpdatedAt: data?.configsUpdatedAt || now,
    aliasesVersion: Number(data?.aliasesVersion) || 1,
    aliasesUpdatedAt: data?.aliasesUpdatedAt || now,
  };
}

let cachedSyncRegistry: SyncRegistryData | null = null;
let lastSyncRegistryFetch = 0;
let isSyncListenerActive = false;
let syncListenerUnsubscribe: (() => void) | null = null;
const syncChangeHandlers: SyncChangeHandler[] = [];

export function onSyncVersionChanged(handler: SyncChangeHandler) {
  syncChangeHandlers.push(handler);
}

function notifySyncChangeHandlers(prev: SyncRegistryData | null, next: SyncRegistryData) {
  for (const handler of syncChangeHandlers) {
    try {
      handler(prev, next);
    } catch (err) {
      console.warn('[SyncRegistry] Handler warning:', err);
    }
  }
}

export function initSyncRegistryListener() {
  if (!adminDb || syncListenerUnsubscribe) return;
  try {
    const docRef = adminDb.collection('app_settings').doc('sync_registry');
    syncListenerUnsubscribe = docRef.onSnapshot(
      (docSnap: any) => {
        if (!docSnap.exists) return;
        const next = normalizeRegistryData(docSnap.data());
        const prev = cachedSyncRegistry;
        cachedSyncRegistry = next;
        lastSyncRegistryFetch = Date.now();
        isSyncListenerActive = true;
        if (prev) {
          notifySyncChangeHandlers(prev, next);
        }
      },
      (err: any) => {
        isSyncListenerActive = false;
        console.warn('[SyncRegistry] onSnapshot listener warning:', err?.message || err);
      }
    );
  } catch (err: any) {
    isSyncListenerActive = false;
    console.warn('[SyncRegistry] Không thể khởi tạo listener sync_registry:', err?.message || err);
  }
}

export async function getSyncRegistry(forceFresh = false): Promise<SyncRegistryData> {
  const now = Date.now();
  if (!forceFresh && cachedSyncRegistry && (isSyncListenerActive || now - lastSyncRegistryFetch < 1500)) {
    return cachedSyncRegistry;
  }
  if (!adminDb) {
    return createDefaultSyncRegistry();
  }

  try {
    const docRef = adminDb.collection('app_settings').doc('sync_registry');
    const docSnap = await docRef.get();
    const prev = cachedSyncRegistry;
    if (docSnap.exists) {
      cachedSyncRegistry = normalizeRegistryData(docSnap.data());
    } else {
      const initial = createDefaultSyncRegistry();
      await docRef.set(initial);
      cachedSyncRegistry = initial;
    }
    lastSyncRegistryFetch = now;
    if (prev && cachedSyncRegistry) {
      notifySyncChangeHandlers(prev, cachedSyncRegistry);
    }
    return cachedSyncRegistry;
  } catch (err) {
    console.warn('[SyncRegistry] Lỗi đọc sync_registry:', err);
    return cachedSyncRegistry || createDefaultSyncRegistry();
  }
}

export async function bumpSyncVersion(type: SyncVersionType): Promise<number> {
  if (!adminDb) return 1;
  const now = new Date().toISOString();
  const docRef = adminDb.collection('app_settings').doc('sync_registry');
  const versionKey = `${type}Version` as keyof SyncRegistryData;
  const updatedKey = `${type}UpdatedAt` as keyof SyncRegistryData;

  try {
    const updatedRegistry = await adminDb.runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      const base = snap.exists ? normalizeRegistryData(snap.data()) : createDefaultSyncRegistry(now);
      const nextVersion = (Number(base[versionKey]) || 1) + 1;
      const merged: SyncRegistryData = {
        ...base,
        [versionKey]: nextVersion,
        [updatedKey]: now,
      };
      tx.set(docRef, { [versionKey]: nextVersion, [updatedKey]: now }, { merge: true });
      return merged;
    });

    cachedSyncRegistry = updatedRegistry;
    lastSyncRegistryFetch = Date.now();
    const finalVersion = Number(updatedRegistry[versionKey]) || 1;
    console.log(`[SyncRegistry] Đã nhảy phiên bản ${type} -> v${finalVersion}`);
    return finalVersion;
  } catch (err) {
    console.error(`[SyncRegistry] Lỗi nhảy phiên bản ${type}:`, err);
    return 1;
  }
}

export function registerSyncRoutes(app: express.Express) {
  app.get('/api/sync/versions', async (req, res) => {
    try {
      const forceFresh = req.query.fresh === '1' || !isSyncListenerActive;
      const registry = await getSyncRegistry(forceFresh);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.json({ success: true, versions: registry });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Lỗi đọc sync_registry' });
    }
  });

  app.post('/api/sync/bump', requireEditorOrAdmin, async (req, res) => {
    try {
      const { type } = req.body || {};
      if (!type || !['features', 'raster', 'configs', 'aliases', 'communes'].includes(type)) {
        return res.status(400).json({ error: 'Loại dữ liệu không hợp lệ (features, raster, configs, aliases, communes)' });
      }
      await bumpSyncVersion(type as SyncVersionType);
      const updated = await getSyncRegistry();
      res.json({ success: true, updatedVersions: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Lỗi cập nhật phiên bản' });
    }
  });
}
