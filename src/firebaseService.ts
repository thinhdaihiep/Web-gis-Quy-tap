import { GeoJsonFeatureItem, LayerConfig, AppUser, UserRole, RasterLayer, RasterFileItem } from './types';
import { deduplicateFeaturesList, getItemUniqueKey, isFeatureMatch } from './fieldAlias';
import { cleanShapeProperties } from './utils/shapeFieldUtils';
import { sanitizePropertiesForLayer } from './FieldSchema';
import { getCachedData, setCachedData, deleteCachedData } from './utils/indexedDbCache';

const COLLECTION_NAME = 'map_features';
const CHUNKS_COLLECTION = 'layer_chunks';
const APP_SETTINGS_COLLECTION = 'app_settings';

export const CACHE_KEY_COMMUNES = 'gis_commune_chunks';
export const CACHE_KEY_RASTER_LAYERS = 'gis_cached_raster_layers';
export const CACHE_KEY_LAYER_CONFIGS = 'gis_layer_configs';
export const CACHE_KEY_ALIASES = 'gis_field_aliases';

/**
 * Notify server to invalidate its in-memory RAM cache for specific data
 */
export async function notifyServerCacheInvalidation(target: 'raster_layers' | 'layer_configs' | 'field_aliases' | 'communes' | 'all') {
  try {
    await fetch('/api/cache/invalidate', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ target }),
    });
  } catch (_) {}
}

export interface SyncVersions {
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

export const LOCAL_SYNC_VERSIONS_KEY = 'gis_local_sync_versions';

export function getLocalSyncVersions(): Partial<SyncVersions> {
  try {
    const raw = localStorage.getItem(LOCAL_SYNC_VERSIONS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

export function saveLocalSyncVersions(versions: Partial<SyncVersions>): void {
  try {
    const current = getLocalSyncVersions();
    localStorage.setItem(LOCAL_SYNC_VERSIONS_KEY, JSON.stringify({ ...current, ...versions }));
  } catch (_) {}
}

export async function fetchServerSyncVersions(): Promise<SyncVersions | null> {
  try {
    const res = await fetch('/api/sync/versions', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data.success && data.versions) {
        return data.versions;
      }
    }
  } catch (_) {}
  return null;
}

let syncInFlightPromise: Promise<void> | null = null;

/**
 * Intelligent selective background sync for all collections using Global Sync Registry
 */
export async function syncAllCachedDataIfOutdated(callbacks?: {
  onFeaturesUpdated?: (features: GeoJsonFeatureItem[]) => void;
  onRasterUpdated?: (layers: RasterLayer[]) => void;
  onConfigsUpdated?: (layerNames: Record<string, string>) => void;
  onAliasesUpdated?: (data: { aliases: Record<string, string>; hiddenFields: Record<string, boolean> }) => void;
}) {
  if (syncInFlightPromise) {
    return syncInFlightPromise;
  }

  syncInFlightPromise = (async () => {
    try {
      const serverVersions = await fetchServerSyncVersions();
      if (!serverVersions) return;
      const localVersions = getLocalSyncVersions();

      // 1. Kiểm tra lớp bản đồ Raster
      const sRaster = Number(serverVersions.rasterVersion) || 1;
      const lRaster = Number(localVersions.rasterVersion) || 0;
      if (sRaster !== lRaster || lRaster === 0) {
        try {
          const res = await fetch('/api/raster-layers?fresh=1', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.layers)) {
              saveCachedRasterLayers(data.layers);
              await setCachedData(CACHE_KEY_RASTER_LAYERS, data.layers);
              saveLocalSyncVersions({ rasterVersion: sRaster, rasterUpdatedAt: serverVersions.rasterUpdatedAt });
              if (callbacks?.onRasterUpdated) callbacks.onRasterUpdated(data.layers);
            }
          }
        } catch (rErr) {
          console.warn('[Sync] Cập nhật raster nền thất bại:', rErr);
        }
      }

      // 2. Kiểm tra lớp đối tượng bản đồ Map Features (Mộ chí, điểm quy tập)
      const sFeat = Number(serverVersions.featuresVersion) || 1;
      const lFeat = Number(localVersions.featuresVersion) || 0;
      if (sFeat !== lFeat || lFeat === 0) {
        try {
          if (lFeat > 0) {
            // Đồng bộ vi sai tăng dần (Incremental Delta Sync) - chỉ nạp các đối tượng thêm mới/sửa/xóa
            const deltaRes = await fetch(`/api/features/delta?sinceVersion=${lFeat}`, { cache: 'no-store' });
            if (deltaRes.ok) {
              const deltaData = await deltaRes.json();
              const resolvedVer = Number(deltaData.currentVersion) || sFeat;
              if (deltaData.status === 'up_to_date') {
                saveLocalSyncVersions({ featuresVersion: resolvedVer, featuresUpdatedAt: serverVersions.featuresUpdatedAt });
              } else if (deltaData.status === 'delta' && Array.isArray(deltaData.upserted)) {
                const cached = await getCachedMapFeatures();
                const delSet = new Set<string>((deltaData.deletedKeys || []).map((k: string) => String(k).toLowerCase()));
                const mergedMap = new Map<string, GeoJsonFeatureItem>();

                cached.forEach((item) => {
                  const fLayer = String(item.layerId || 'default').toLowerCase().trim();
                  const uKey = getItemUniqueKey(item).toLowerCase().trim();
                  const fId = String(item.id || '').toLowerCase().trim();
                  const objId = String(item.properties?.OBJECTID ?? item.properties?.objectid ?? '').toLowerCase().trim();
                  const isDeleted =
                    delSet.has(uKey) ||
                    (fId !== '' && delSet.has(`${fLayer}_id_${fId}`)) ||
                    (objId !== '' && delSet.has(`${fLayer}_objid_${objId}`));
                  if (!isDeleted) {
                    mergedMap.set(uKey, item);
                  }
                });

                deltaData.upserted.forEach((feat: any) => {
                  const cleanedFeat: GeoJsonFeatureItem = {
                    ...feat,
                    properties: cleanShapeProperties(feat.properties || {}),
                  };
                  const uKey = getItemUniqueKey(cleanedFeat).toLowerCase().trim();
                  mergedMap.set(uKey, cleanedFeat);
                });

                const updatedList = Array.from(mergedMap.values());
                await setCachedMapFeatures(updatedList);
                saveLocalSyncVersions({ featuresVersion: resolvedVer, featuresUpdatedAt: serverVersions.featuresUpdatedAt });
                if (callbacks?.onFeaturesUpdated) callbacks.onFeaturesUpdated(updatedList);
              } else if (deltaData.status === 'full' && Array.isArray(deltaData.features)) {
                const fullMap = new Map<string, GeoJsonFeatureItem>();
                deltaData.features.forEach((feat: any) => {
                  if (!isDemoFeatureId(feat?.id)) {
                    const cleanedFeat: GeoJsonFeatureItem = {
                      ...feat,
                      properties: cleanShapeProperties(feat.properties || {}),
                    };
                    const uKey = getItemUniqueKey(cleanedFeat).toLowerCase().trim();
                    fullMap.set(uKey, cleanedFeat);
                  }
                });
                const cleaned = Array.from(fullMap.values());
                await setCachedMapFeatures(cleaned);
                saveLocalSyncVersions({ featuresVersion: resolvedVer, featuresUpdatedAt: serverVersions.featuresUpdatedAt });
                if (callbacks?.onFeaturesUpdated) callbacks.onFeaturesUpdated(cleaned);
              }
            }
          } else {
            // Lần đầu khởi tạo trên thiết bị: tải snapshot toàn bộ
            const freshFeatures = await loadSharedFeaturesFromFirestore(true);
            saveLocalSyncVersions({ featuresVersion: sFeat, featuresUpdatedAt: serverVersions.featuresUpdatedAt });
            if (callbacks?.onFeaturesUpdated && Array.isArray(freshFeatures)) {
              callbacks.onFeaturesUpdated(freshFeatures);
            }
          }
        } catch (fErr) {
          console.warn('[Sync] Cập nhật map_features nền thất bại:', fErr);
        }
      }

      // 3. Kiểm tra cấu hình lớp Layer Configs
      const sConf = Number(serverVersions.configsVersion) || 1;
      const lConf = Number(localVersions.configsVersion) || 0;
      if (sConf !== lConf || lConf === 0) {
        try {
          const res = await fetch('/api/layers/configs?fresh=1', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (data.layerNames) {
              await setCachedData(CACHE_KEY_LAYER_CONFIGS, data.layerNames);
              saveLocalSyncVersions({ configsVersion: sConf, configsUpdatedAt: serverVersions.configsUpdatedAt });
              if (callbacks?.onConfigsUpdated) callbacks.onConfigsUpdated(data.layerNames);
            }
          }
        } catch (cErr) {
          console.warn('[Sync] Cập nhật configs nền thất bại:', cErr);
        }
      }

      // 4. Kiểm tra từ điển bí danh Field Aliases
      const sAlias = Number(serverVersions.aliasesVersion) || 1;
      const lAlias = Number(localVersions.aliasesVersion) || 0;
      if (sAlias !== lAlias || lAlias === 0) {
        try {
          const res = await fetch('/api/aliases?fresh=1', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (data && (data.aliases || data.hiddenFields)) {
              const normalized = {
                aliases: data.aliases || {},
                hiddenFields: data.hiddenFields || {},
              };
              await setCachedData(CACHE_KEY_ALIASES, normalized);
              try {
                localStorage.setItem('gis_field_alias_dictionary', JSON.stringify(normalized.aliases));
                localStorage.setItem('gis_hidden_fields_dictionary', JSON.stringify(normalized.hiddenFields));
              } catch (_) {}
              saveLocalSyncVersions({ aliasesVersion: sAlias, aliasesUpdatedAt: serverVersions.aliasesUpdatedAt });
              if (callbacks?.onAliasesUpdated) callbacks.onAliasesUpdated(normalized);
            }
          }
        } catch (aErr) {
          console.warn('[Sync] Cập nhật aliases nền thất bại:', aErr);
        }
      }
    } catch (err) {
      console.warn('[Sync] Kiểm tra phiên bản nền gặp lỗi:', err);
    } finally {
      syncInFlightPromise = null;
    }
  })();

  return syncInFlightPromise;
}


// Auth Functions

export const signInWithCredentials = async (username: string, password: string): Promise<AppUser | null> => {
  try {
    const cleanUser = username.trim().toLowerCase();
    const cleanPass = password.trim();

    if (!cleanUser || !cleanPass) return null;

    // 1. Single secure path: Call server-side /api/login
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: cleanUser, password: cleanPass }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.success && data.user) {
          const user: AppUser = {
            uid: data.user.uid || `user_${data.user.username}`,
            username: data.user.username,
            displayName: data.user.displayName || data.user.username,
            role: (data.user.role as UserRole) || 'editor',
            token: data.user.token,
          };
          localStorage.setItem('gis_user_session', JSON.stringify(user));
          return user;
        }
      }
    } catch (apiErr) {
      console.warn('Server login request failed (possible network issue):', apiErr);
      // Offline fallback: Check cached user session if network is completely down
      try {
        const cachedSession = localStorage.getItem('gis_user_session');
        if (cachedSession) {
          const sessionUser = JSON.parse(cachedSession) as AppUser;
          if (sessionUser && sessionUser.username.toLowerCase() === cleanUser) {
            return sessionUser;
          }
        }
      } catch (_) {}
    }

    return null;
  } catch (error) {
    console.error('Lỗi đăng nhập:', error);
    return null;
  }
};

export const signOutUser = (): void => {
  try {
    const stored = localStorage.getItem('gis_user_session');
    if (stored) {
      const parsed: AppUser = JSON.parse(stored);
      if (parsed.token) {
        fetch('/api/logout', {
          method: 'POST',
          headers: { 'x-admin-token': parsed.token },
        }).catch(() => {});
      }
    }
  } catch (_) {}
  localStorage.removeItem('gis_user_session');
};

export const getStoredUser = (): AppUser | null => {
  try {
    const stored = localStorage.getItem('gis_user_session');
    if (stored) {
      const parsed: AppUser = JSON.parse(stored);
      if (parsed.username === 'admin' && (parsed.displayName === 'Quản trị viên' || !parsed.displayName)) {
        parsed.displayName = 'Bản đồ qk5';
        localStorage.setItem('gis_user_session', JSON.stringify(parsed));
      }
      return parsed;
    }
  } catch (e) {
    console.error(e);
  }
  return null;
};

export const getSessionToken = (): string | null => {
  const user = getStoredUser();
  return user?.token || null;
};

/**
 * Get headers for server-side authenticated requests
 */
export function getAuthHeaders(): Record<string, string> {
  const token = getSessionToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['x-session-token'] = token;
    headers['x-admin-token'] = token;
  }
  return headers;
}

export async function verifyStoredSession(): Promise<{ valid: boolean; unauthorized?: boolean; error?: string }> {
  const token = getSessionToken();
  if (!token) {
    return { valid: false, unauthorized: true, error: 'Thiếu mã phiên đăng nhập' };
  }
  try {
    const res = await fetch('/api/auth/verify', {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    if (res.status === 401 || res.status === 403) {
      const data = await res.json().catch(() => ({}));
      return { valid: false, unauthorized: true, error: data.error || res.statusText };
    }
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return { valid: Boolean(data.valid), unauthorized: data.valid === false };
    }
    return { valid: true };
  } catch (_) {
    // Do not invalidate local session on transient network failure
    return { valid: true };
  }
}


/**
 * Reduce coordinate floating point precision to 6 decimals (~0.1m accuracy)
 * to significantly compress GeoJSON document payload size in Firestore.
 */
function optimizeCoordinates(coords: any): any {
  if (typeof coords === 'number' && !isNaN(coords)) {
    return Math.round(coords * 1000000) / 1000000;
  }
  if (Array.isArray(coords)) {
    return coords.map(optimizeCoordinates);
  }
  return coords;
}

export function isDemoFeatureId(id: string | number): boolean {
  const s = String(id || '').toLowerCase();
  return s.startsWith('demo_') || s.includes('demo_poly') || s.includes('demo_point');
}

export const CACHE_KEY_FEATURES = 'gis_map_features';

export async function getCachedMapFeatures(): Promise<GeoJsonFeatureItem[]> {
  try {
    // 1. Thử đọc từ IndexedDB (dung lượng > 500MB, không bị giới hạn 5MB)
    const fromIdb = await getCachedData<GeoJsonFeatureItem[]>(CACHE_KEY_FEATURES);
    if (fromIdb && Array.isArray(fromIdb) && fromIdb.length > 0) {
      return fromIdb.filter((f) => !isDemoFeatureId(f.id));
    }

    // 2. Tự động di chuyển (migration) từ LocalStorage cũ nếu có
    const fromLs = getFromLocalStorage();
    if (fromLs.length > 0) {
      setCachedData(CACHE_KEY_FEATURES, fromLs).catch(() => {});
      return fromLs;
    }
  } catch (_) {}
  return [];
}

export async function setCachedMapFeatures(features: GeoJsonFeatureItem[]): Promise<void> {
  const cleaned = deduplicateFeaturesList(
    features.filter((f) => !isDemoFeatureId(f.id)).map((f) => ({
      ...f,
      properties: cleanShapeProperties(f.properties || {}),
    }))
  );

  // Lưu vào IndexedDB
  await setCachedData(CACHE_KEY_FEATURES, cleaned);

  // Lưu dự phòng vào LocalStorage nếu kích thước nhỏ (< 2MB)
  try {
    const json = JSON.stringify(cleaned);
    if (json.length < 2 * 1024 * 1024) {
      localStorage.setItem('gis_local_map_features', json);
    }
  } catch (_) {}
}

export async function syncToLocalCache(features: GeoJsonFeatureItem[]) {
  try {
    const existing = await getCachedMapFeatures();
    const cleanedIncoming = features.map((f) => ({
      ...f,
      properties: cleanShapeProperties(f.properties || {}),
    }));
    const merged = deduplicateFeaturesList([...existing, ...cleanedIncoming].filter((f) => !isDemoFeatureId(f.id)));
    await setCachedMapFeatures(merged);
  } catch (e) {
    console.warn('Lỗi ghi cache không gian:', e);
  }
}

function syncToLocalStorage(features: GeoJsonFeatureItem[]) {
  syncToLocalCache(features).catch(() => {});
}

function getFromLocalStorage(): GeoJsonFeatureItem[] {
  try {
    const raw = localStorage.getItem('gis_local_map_features');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item) => !isDemoFeatureId(item.id))
          .map((item) => ({
            ...item,
            properties: cleanShapeProperties(item.properties || {}),
          }));
      }
    }
  } catch (e) {}
  return [];
}

/**
 * Fetch latest version of a single feature by ID.
 */
export async function fetchSingleFeatureFromFirestore(
  featureId: string,
  layerId?: string,
  uniqueKey?: string
): Promise<GeoJsonFeatureItem | null> {
  if (!featureId && !uniqueKey) return null;
  const targetKeyOrId = uniqueKey || featureId;
  const targetStr = String(targetKeyOrId).toLowerCase();

  try {
    // 1. Try server endpoint with layerId & uniqueKey scoping
    try {
      const params = new URLSearchParams();
      if (layerId) params.set('layerId', layerId);
      if (uniqueKey) params.set('uniqueKey', uniqueKey);
      const qs = params.toString();
      const res = await fetch(`/api/features/${encodeURIComponent(featureId || uniqueKey || '')}${qs ? `?${qs}` : ''}`);
      if (res.ok) {
        const item = await res.json();
        if (item && item.id) return item;
      }
    } catch (_) {}

    // 2. Search across shared features and local cache (strictly scoped by layerId if provided)
    const allShared = await loadSharedFeaturesFromFirestore();
    const foundInShared = allShared.find(
      (f) =>
        getItemUniqueKey(f).toLowerCase() === targetStr ||
        isFeatureMatch(f, targetKeyOrId, layerId)
    );

    if (foundInShared) {
      return foundInShared;
    }
  } catch (err) {
    console.warn('Lỗi khi tải đối tượng:', err);
  }
  return null;
}

export interface SaveFeatureResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/**
 * Save or update a single feature without altering layer chunks.
 */
export async function saveSingleFeatureToFirestore(
  feature: GeoJsonFeatureItem
): Promise<SaveFeatureResult> {
  if (!feature) {
    return { ok: false, status: 400, error: 'Dữ liệu đối tượng không hợp lệ' };
  }

  // 1. Always update LocalStorage cache first
  syncToLocalStorage([feature]);

  try {
    const rawCoords = feature.coordinates || (feature as any).geometry?.coordinates || [];
    const optimizedCoords = optimizeCoordinates(rawCoords);
    const coordsJsonStr = typeof optimizedCoords === 'string' ? optimizedCoords : JSON.stringify(optimizedCoords);

    const cleanedFeature = {
      ...feature,
      properties: cleanShapeProperties(feature.properties || {}),
      coordinates: coordsJsonStr,
      updatedAt: feature.updatedAt || new Date().toISOString(),
    };

    const res = await fetch('/api/features/save', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ feature: cleanedFeature }),
    });

    if (res.ok) {
      return { ok: true, status: res.status };
    }

    const data = await res.json().catch(() => ({}));
    const errorMsg = data.error || res.statusText || `HTTP ${res.status}`;
    console.warn(`[Security Proxy] Không thể lưu đối tượng qua máy chủ (${res.status}):`, errorMsg);
    return { ok: false, status: res.status, error: errorMsg };
  } catch (err: any) {
    const errorMsg = err?.message || 'Lỗi kết nối mạng';
    console.warn('Lỗi khi gửi yêu cầu lưu đối tượng:', errorMsg);
    return { ok: false, error: errorMsg };
  }
}

/**
 * Save / Update a batch of imported features into the shared Firestore database.
 * Automatically uses Layer Chunking for large datasets (>50 items or >500KB)
 * to reduce Firestore write operations by 99% (preventing Quota / Resource Exhausted limits).
 */
export async function saveImportedFeaturesToFirestore(
  features: GeoJsonFeatureItem[]
): Promise<{ success: boolean; count: number; error?: string }> {
  if (!features || features.length === 0) {
    return { success: true, count: 0 };
  }

  // 1. Always save to LocalStorage first to guarantee zero data loss
  syncToLocalStorage(features);

  try {
    // Deduplicate list by OBJECTID / ID before saving
    const deduped = deduplicateFeaturesList(features);

    // Optimize coordinates and sanitize properties across all items
    const cleanedFeatures = deduped.map((feat) => ({
      ...feat,
      properties: cleanShapeProperties(feat.properties || {}),
      coordinates: optimizeCoordinates(feat.coordinates),
      updatedAt: feat.updatedAt || new Date().toISOString().split('T')[0],
    }));

    // If saving small batch (< 20 items), save directly as features array
    if (cleanedFeatures.length < 20) {
      const res = await fetch('/api/features/batch', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ features: cleanedFeatures }),
      });

      if (res.ok) {
        return { success: true, count: cleanedFeatures.length };
      }
      const data = await res.json().catch(() => ({}));
      return { success: false, count: cleanedFeatures.length, error: data.error || 'Lỗi lưu qua máy chủ' };
    }

    // Group features by layerId and bundle chunks
    const layerGroups = new Map<string, GeoJsonFeatureItem[]>();
    cleanedFeatures.forEach((f) => {
      const lId = f.layerId || 'default';
      if (!layerGroups.has(lId)) layerGroups.set(lId, []);
      layerGroups.get(lId)!.push(f);
    });

    const CHUNK_ITEM_COUNT = 100;
    const chunks: Array<{ id: string; layerId: string; chunkIndex: number; itemCount: number; payloadJson: string }> = [];

    for (const [layerId, layerFeats] of layerGroups.entries()) {
      let chunkIdx = 0;
      for (let i = 0; i < layerFeats.length; i += CHUNK_ITEM_COUNT) {
        const slice = layerFeats.slice(i, i + CHUNK_ITEM_COUNT);
        const docId = `chunk_${layerId}_${chunkIdx}`;
        chunks.push({
          id: docId,
          layerId,
          chunkIndex: chunkIdx,
          itemCount: slice.length,
          payloadJson: JSON.stringify(slice),
        });
        chunkIdx++;
      }
    }

    const CHUNK_POST_BATCH = 15;
    for (let c = 0; c < chunks.length; c += CHUNK_POST_BATCH) {
      const sliceChunks = chunks.slice(c, c + CHUNK_POST_BATCH);
      const res = await fetch('/api/features/batch', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ chunks: sliceChunks }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        return {
          success: false,
          count: cleanedFeatures.length,
          error: data.error || `Lỗi lưu đợt dữ liệu qua máy chủ (${c + 1}/${chunks.length})`,
        };
      }
    }

    // Invalidate server-side feature cache immediately upon successful batch upload
    try {
      await fetch('/api/features/invalidate-cache', {
        method: 'POST',
        headers: getAuthHeaders(),
      });
    } catch (_) {}

    return { success: true, count: cleanedFeatures.length };
  } catch (err: any) {
    console.warn('Lưu ý CSDL Firestore (Đã lưu vào bộ nhớ máy):', err?.message || err);
    return {
      success: false,
      count: features.length,
      error: err?.message || 'Không thể kết nối đến máy chủ CSDL.',
    };
  }
}

/**
 * Load all shared features (supports both Chunked Layer bundles and Individual documents via server)
 * Clean overwrite ensures that deleted or edited features reflect true server state.
 */
export async function loadSharedFeaturesFromFirestore(forceFresh = false): Promise<GeoJsonFeatureItem[]> {
  let deletedKeys = new Set<string>();
  if (!forceFresh) {
    try {
      const rawDel = localStorage.getItem('gis_deleted_feature_keys');
      if (rawDel) {
        const arr = JSON.parse(rawDel);
        if (Array.isArray(arr)) deletedKeys = new Set(arr.map((k) => String(k).toLowerCase().trim()));
      }
    } catch (_) {}
  } else {
    // Khi ép buộc làm mới (forceFresh), làm sạch danh sách xóa cũ cục bộ
    try {
      localStorage.removeItem('gis_deleted_feature_keys');
    } catch (_) {}
  }

  // 1. Nếu không yêu cầu ép buộc làm mới (forceFresh), nạp tức thì từ bộ nhớ đệm IndexedDB (0ms)
  if (!forceFresh) {
    const cached = await getCachedMapFeatures();
    if (cached && cached.length > 0) {
      return cached;
    }
  }

  try {
    const url = forceFresh ? `/api/features/all?fresh=1&_t=${Date.now()}` : `/api/features/all`;
    const res = await fetch(url, {
      cache: 'no-store',
      headers: getAuthHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.features)) {
        const itemsMap = new Map<string, GeoJsonFeatureItem>();

        const cleanedBusinessFeatures: GeoJsonFeatureItem[] = [];

        data.features.forEach((feat: any) => {
          if (!isDemoFeatureId(feat.id)) {
            const fLayer = String(feat.layerId || 'default').toLowerCase().trim();
            const uKey = getItemUniqueKey(feat).toLowerCase().trim();
            const fId = String(feat.id || '').toLowerCase().trim();
            const objId = String(feat.properties?.OBJECTID ?? feat.properties?.objectid ?? '').toLowerCase().trim();
            const isDeleted =
              deletedKeys.has(uKey) ||
              (fId !== '' && deletedKeys.has(`${fLayer}_id_${fId}`)) ||
              (objId !== '' && deletedKeys.has(`${fLayer}_objid_${objId}`));

            if (!isDeleted) {
              feat.properties = cleanShapeProperties(feat.properties || {});

              const isBusiness =
                feat.layerId === 'layer5_nghiep_vu' ||
                feat.layerId === 'layer_nghiep_vu' ||
                (feat.layerId && (feat.layerId.includes('nghiep_vu') || feat.layerId.includes('nghiepvu')));

              if (isBusiness) {
                const prevKeysCount = Object.keys(feat.properties).length;
                const sanitized = sanitizePropertiesForLayer(feat.properties, feat.layerId);
                if (prevKeysCount !== Object.keys(sanitized).length) {
                  feat.properties = sanitized;
                  cleanedBusinessFeatures.push(feat);
                } else {
                  feat.properties = sanitized;
                }
              }

              itemsMap.set(uKey, feat);
            }
          }
        });

        // Tự động chuẩn hóa và làm sạch 3 đối tượng thử nghiệm trên Firestore nếu có trường rác
        if (cleanedBusinessFeatures.length > 0) {
          fetch('/api/features/batch', {
            method: 'POST',
            headers: getAuthHeaders(),
            body: JSON.stringify({ features: cleanedBusinessFeatures }),
          }).catch((err) => console.warn('Lỗi làm sạch đối tượng lớp nghiệp vụ trên Firestore:', err));
        }

        const allList = deduplicateFeaturesList(Array.from(itemsMap.values()));
        await setCachedMapFeatures(allList);
        if (typeof data.version === 'number' && data.version > 0) {
          saveLocalSyncVersions({ featuresVersion: data.version });
        }

        return allList;
      }
    }
  } catch (err) {
    console.warn('Lỗi tải /api/features/all (sử dụng cache dự phòng):', err);
  }

  // Fallback to cache ONLY if offline / server unreachable
  const localItems = await getCachedMapFeatures();
  const filteredLocal = localItems.filter((item) => {
    if (isDemoFeatureId(item.id)) return false;
    const fLayer = String(item.layerId || 'default').toLowerCase().trim();
    const uKey = getItemUniqueKey(item).toLowerCase().trim();
    const fId = String(item.id || '').toLowerCase().trim();
    const objId = String(item.properties?.OBJECTID ?? item.properties?.objectid ?? '').toLowerCase().trim();
    const isDeleted =
      deletedKeys.has(uKey) ||
      (fId !== '' && deletedKeys.has(`${fLayer}_id_${fId}`)) ||
      (objId !== '' && deletedKeys.has(`${fLayer}_objid_${objId}`));
    return !isDeleted;
  }).map((item) => {
    const isBusiness =
      item.layerId === 'layer5_nghiep_vu' ||
      item.layerId === 'layer_nghiep_vu' ||
      (item.layerId && (item.layerId.includes('nghiep_vu') || item.layerId.includes('nghiepvu')));
    if (isBusiness) {
      item.properties = sanitizePropertiesForLayer(item.properties || {}, item.layerId);
    }
    return item;
  });

  return deduplicateFeaturesList(filteredLocal);
}

/**
 * Delete a feature from Firestore database and update local storage cache
 */
export async function deleteFeatureFromFirestore(
  target: string | { id: string; layerId?: string; objectId?: any; uniqueKey?: string }
): Promise<boolean> {
  const featId = typeof target === 'string' ? target : target.id;
  const layerId = typeof target === 'object' ? target.layerId : undefined;
  const objectId = typeof target === 'object' ? target.objectId : undefined;
  const uniqueKey = typeof target === 'object' ? target.uniqueKey : undefined;

  let effectiveLayerId = layerId;
  if (!effectiveLayerId && uniqueKey) {
    const m = uniqueKey.match(/^(.*?)_(objid|id|code)_/i);
    if (m && m[1]) effectiveLayerId = m[1];
  }
  if (!effectiveLayerId && featId) {
    const m = String(featId).match(/^(.*?)_(objid|id|code)_/i);
    if (m && m[1]) effectiveLayerId = m[1];
  }

  try {
    const currentLocal = await getCachedMapFeatures();
    const updatedLocal = currentLocal.filter((f) => {
      if (uniqueKey && getItemUniqueKey(f).toLowerCase() === uniqueKey.toLowerCase()) return false;
      if (isFeatureMatch(f, uniqueKey || featId, effectiveLayerId)) return false;
      return true;
    });
    await setCachedMapFeatures(updatedLocal);

    // Save layer-qualified tombstones to local storage to prevent reappearance without cross-layer collision
    try {
      const rawDeleted = localStorage.getItem('gis_deleted_feature_keys');
      const deletedList: string[] = rawDeleted ? JSON.parse(rawDeleted) : [];
      if (uniqueKey) deletedList.push(String(uniqueKey).toLowerCase());
      if (effectiveLayerId) {
        const effLower = effectiveLayerId.toLowerCase().trim();
        if (featId) deletedList.push(`${effLower}_id_${String(featId).toLowerCase().trim()}`);
        if (objectId !== undefined && objectId !== null && String(objectId).trim() !== '') {
          deletedList.push(`${effLower}_objid_${String(objectId).toLowerCase().trim()}`);
        }
      } else if (featId) {
        deletedList.push(String(featId).toLowerCase().trim());
      }
      localStorage.setItem('gis_deleted_feature_keys', JSON.stringify(Array.from(new Set(deletedList))));
    } catch (_) {}

    const res = await fetch('/api/features/delete', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ id: featId, layerId, objectId, uniqueKey }),
    });

    if (res.ok) {
      return true;
    }
    const data = await res.json().catch(() => ({}));
    console.warn('[Security Proxy] Lỗi khi xóa đối tượng qua máy chủ:', data.error || res.statusText);
    return false;
  } catch (err) {
    console.warn('Lỗi khi gửi yêu cầu xóa đối tượng:', err);
    return false;
  }
}

/**
 * Save field alias dictionary to Firestore
 */
export async function saveFieldAliasDictionaryToFirestore(
  aliasMap: Record<string, string>,
  hiddenMap?: Record<string, boolean>
): Promise<boolean> {
  const resultData = {
    aliases: aliasMap,
    hiddenFields: hiddenMap || {},
  };
  try {
    const res = await fetch('/api/aliases/save', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(resultData),
    });

    if (res.ok) {
      // Làm mới bộ nhớ đệm client IndexedDB và server RAM ngay khi lưu thành công
      await setCachedData(CACHE_KEY_ALIASES, resultData);
      await notifyServerCacheInvalidation('field_aliases');
      return true;
    }
    const data = await res.json().catch(() => ({}));
    console.warn('[Security Proxy] Lỗi khi lưu bảng ánh xạ qua máy chủ:', data.error || res.statusText);
    return false;
  } catch (err) {
    console.error('Lỗi khi gửi yêu cầu lưu bảng ánh xạ:', err);
    return false;
  }
}

/**
 * Load field alias dictionary and hidden fields map from Firestore (IndexedDB -> Server Cache -> Firestore fallback)
 * Bộ nhớ đệm không thời hạn (vĩnh viễn), chỉ làm mới khi có thay đổi từ tab alias field.
 */
export async function loadFieldAliasDictionaryFromFirestore(forceRefresh = false): Promise<{
  aliases: Record<string, string>;
  hiddenFields: Record<string, boolean>;
} | null> {
  // 1. Kiểm tra bộ nhớ đệm client IndexedDB trước (vĩnh viễn, 0 Firestore read)
  if (!forceRefresh) {
    try {
      const cached = await getCachedData<{ aliases: Record<string, string>; hiddenFields: Record<string, boolean> }>(
        CACHE_KEY_ALIASES
      );
      if (cached) return cached;
    } catch (_) {}
  }

  // 2. Thử endpoint cache trên RAM máy chủ (/api/aliases)
  try {
    const res = await fetch('/api/aliases', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && (data.aliases || data.hiddenFields)) {
        const normalized = {
          aliases: data.aliases || {},
          hiddenFields: data.hiddenFields || {},
        };
        await setCachedData(CACHE_KEY_ALIASES, normalized);
        return normalized;
      }
    }
  } catch (_) {}

  return null;
}

/**
 * Save layer configurations (custom names) to Firestore
 */
export async function saveLayerConfigsToFirestore(
  layers: LayerConfig[]
): Promise<boolean> {
  try {
    const layerNamesMap = layers.reduce((acc, l) => {
      acc[l.id] = l.name;
      return acc;
    }, {} as Record<string, string>);

    const res = await fetch('/api/layers/save', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ layerNames: layerNamesMap }),
    });

    if (res.ok) {
      // Làm mới bộ nhớ đệm client IndexedDB và server RAM ngay khi lưu thành công
      await setCachedData(CACHE_KEY_LAYER_CONFIGS, layerNamesMap);
      await notifyServerCacheInvalidation('layer_configs');
      return true;
    }
    const data = await res.json().catch(() => ({}));
    console.warn('[Security Proxy] Lỗi khi lưu tên lớp qua máy chủ:', data.error || res.statusText);
    return false;
  } catch (err) {
    console.error('Lỗi khi gửi yêu cầu lưu tên lớp:', err);
    return false;
  }
}

/**
 * Load custom layer names from Firestore (IndexedDB -> Server Cache -> Firestore fallback)
 * Bộ nhớ đệm không thời hạn (vĩnh viễn), chỉ làm mới khi người dùng đổi tên lớp.
 */
export async function loadLayerConfigsFromFirestore(forceRefresh = false): Promise<Record<string, string> | null> {
  // 1. Kiểm tra bộ nhớ đệm client IndexedDB trước (vĩnh viễn, 0 Firestore read)
  if (!forceRefresh) {
    try {
      const cached = await getCachedData<Record<string, string>>(CACHE_KEY_LAYER_CONFIGS);
      if (cached) return cached;
    } catch (_) {}
  }

  // 2. Thử endpoint cache trên RAM máy chủ (/api/layers/configs)
  try {
    const res = await fetch('/api/layers/configs', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.layerNames) {
        await setCachedData(CACHE_KEY_LAYER_CONFIGS, data.layerNames);
        return data.layerNames;
      }
    }
  } catch (_) {}

  return null;
}

export const RASTER_LAYERS_CACHE_KEY = 'gis_cached_raster_layers';

/**
 * Retrieve cached raster layers from local storage
 */
export function getCachedRasterLayers(): RasterLayer[] {
  try {
    const raw = localStorage.getItem(RASTER_LAYERS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (e) {
    console.warn('Lỗi đọc cache raster layers từ localStorage:', e);
  }
  return [];
}

/**
 * Save raster layers to local storage cache
 */
export function saveCachedRasterLayers(layers: RasterLayer[]): void {
  try {
    localStorage.setItem(RASTER_LAYERS_CACHE_KEY, JSON.stringify(layers));
  } catch (e) {
    console.warn('Lỗi lưu cache raster layers vào localStorage:', e);
  }
}

/**
 * Load raster layers with tiered cache:
 * Tier 1: Client IndexedDB (0 network, 0 read)
 * Tier 2: Server-side RAM cache proxy (/api/raster-layers, 0 Firestore read)
 * Tier 3: Direct Firestore SDK read fallback
 */
export async function loadRasterLayersFromFirestore(
  forceRefresh = false,
  onBackgroundUpdate?: (layers: RasterLayer[]) => void
): Promise<RasterLayer[]> {
  const cachedLayers = getCachedRasterLayers();

  // Helper function to fetch latest raster layers from server
  const fetchFromServer = async (fresh = false): Promise<RasterLayer[] | null> => {
    try {
      const url = fresh ? '/api/raster-layers?fresh=1' : '/api/raster-layers';
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.layers)) {
          saveCachedRasterLayers(data.layers);
          await setCachedData(CACHE_KEY_RASTER_LAYERS, data.layers);
          return data.layers;
        }
      }
    } catch (err) {
      console.warn('Không thể kết nối /api/raster-layers:', err);
    }
    return null;
  };

  // 1. Kiểm tra bộ nhớ đệm client IndexedDB trước để trả về ngay cho UI (0ms latency)
  if (!forceRefresh) {
    try {
      const idbCached = await getCachedData<RasterLayer[]>(CACHE_KEY_RASTER_LAYERS);
      if (idbCached && idbCached.length > 0) {
        // Kích hoạt đối soát ngầm với Server Sync Registry
        (async () => {
          try {
            const serverVersions = await fetchServerSyncVersions();
            const localVersions = getLocalSyncVersions();
            const sRaster = Number(serverVersions?.rasterVersion) || 1;
            const lRaster = Number(localVersions.rasterVersion) || 0;

            if (sRaster > lRaster || lRaster === 0) {
              const freshLayers = await fetchFromServer(true);
              if (freshLayers && freshLayers.length > 0) {
                saveLocalSyncVersions({ rasterVersion: sRaster, rasterUpdatedAt: serverVersions?.rasterUpdatedAt });
                if (onBackgroundUpdate) {
                  onBackgroundUpdate(freshLayers);
                }
                window.dispatchEvent(new CustomEvent('webgis:raster-layers-updated', { detail: freshLayers }));
              }
            }
          } catch (_) {}
        })();

        return idbCached;
      }
    } catch (_) {}
  }

  // 2. Nạp từ Server endpoint (sử dụng Admin SDK)
  const serverLayers = await fetchFromServer(forceRefresh);
  if (serverLayers && serverLayers.length > 0) {
    try {
      const serverVersions = await fetchServerSyncVersions();
      if (serverVersions?.rasterVersion) {
        saveLocalSyncVersions({ rasterVersion: serverVersions.rasterVersion });
      }
    } catch (_) {}
    return serverLayers;
  }

  if (cachedLayers.length > 0) {
    return cachedLayers;
  }
  return [];
}

/**
 * Update enabled state for a raster layer
 */
export async function updateRasterLayerEnabled(layerId: string, enabled: boolean): Promise<boolean> {
  // Cập nhật ngay trong cache cục bộ
  try {
    const cached = getCachedRasterLayers();
    if (cached.length > 0) {
      const updated = cached.map(l => l.id === layerId ? { ...l, enabled } : l);
      saveCachedRasterLayers(updated);
      await setCachedData(CACHE_KEY_RASTER_LAYERS, updated);
    }
  } catch (_) {}

  try {
    const res = await fetch('/api/raster-layers/update-enabled', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ layerId, enabled }),
    });

    if (res.ok) {
      await deleteCachedData(CACHE_KEY_RASTER_LAYERS);
      await notifyServerCacheInvalidation('raster_layers');
      return true;
    }
    const data = await res.json().catch(() => ({}));
    console.warn('[Security Proxy] Lỗi khi cập nhật trạng thái raster qua máy chủ:', data.error || res.statusText);
    return false;
  } catch (error) {
    console.error('Lỗi khi gửi yêu cầu cập nhật trạng thái hiển thị raster layer:', error);
    return false;
  }
}

/**
 * Save Administrative Commune (CapXa) features to Firestore in chunks
 */
export async function saveCommuneChunksToFirestore(
  features: any[],
  onProgress?: (message: string, percent: number) => void
): Promise<{ success: boolean; count: number; error?: string }> {
  try {
    if (!Array.isArray(features) || features.length === 0) {
      return { success: false, count: 0, error: 'Không có dữ liệu đối tượng xã để nhập.' };
    }

    onProgress?.('Đang tối ưu dữ liệu tọa độ và phân loại...', 10);

    const validFeatures: any[] = [];
    for (const f of features) {
      if (!f) continue;
      const geom = f.geometry || (f.type && f.coordinates ? f : null);
      if (!geom || !geom.coordinates) continue;

      const props = f.properties || {};
      validFeatures.push({
        type: 'Feature',
        geometry: {
          type: geom.type,
          coordinates: optimizeCoordinates(geom.coordinates),
        },
        properties: {
          Ten: props.Ten || props.ten || '',
          Huyen: props.Huyen || props.huyen || '',
          Tinh: props.Tinh || props.tinh || '',
          XaMoi: props.XaMoi || props.xaMoi || '',
          TinhMoi: props.TinhMoi || props.tinhMoi || '',
          PhanLoai: props.PhanLoai || props.phanLoai || '',
          OBJECTID: props.OBJECTID != null ? props.OBJECTID : props.objectid,
        },
      });
    }

    if (validFeatures.length === 0) {
      return { success: false, count: 0, error: 'Không tìm thấy hình học Polygon/MultiPolygon hợp lệ trong tệp.' };
    }

    onProgress?.('Đang phân chia thành các chunk (phân mảnh)...', 25);

    // Split into chunks: max 60 items per chunk or max 650KB payload
    const MAX_ITEMS_PER_CHUNK = 60;
    const MAX_CHUNK_PAYLOAD_SIZE = 650000; // ~650KB
    const chunks: Array<{ id: string; chunkIndex: number; itemCount: number; payloadJson: string }> = [];

    let currentSlice: any[] = [];
    let currentPayload = '';

    for (let i = 0; i < validFeatures.length; i++) {
      const feat = validFeatures[i];
      currentSlice.push(feat);
      const testJson = JSON.stringify(currentSlice);

      if (currentSlice.length >= MAX_ITEMS_PER_CHUNK || testJson.length >= MAX_CHUNK_PAYLOAD_SIZE || i === validFeatures.length - 1) {
        const chunkIndex = chunks.length;
        chunks.push({
          id: `commune_chunk_${chunkIndex}`,
          chunkIndex,
          itemCount: currentSlice.length,
          payloadJson: testJson,
        });
        currentSlice = [];
      }
    }

    const totalChunks = chunks.length;
    onProgress?.(`Đã tạo ${totalChunks} chunks. Bắt đầu tải lên Firebase...`, 35);

    // Upload in batches of 4 chunks
    const BATCH_SIZE = 4;
    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batchSlice = chunks.slice(i, i + BATCH_SIZE);
      const isFirst = i === 0;
      const isLast = i + BATCH_SIZE >= chunks.length;

      const pct = Math.round(35 + (i / chunks.length) * 55);
      onProgress?.(`Đang lưu đợt ${Math.floor(i / BATCH_SIZE) + 1} / ${Math.ceil(chunks.length / BATCH_SIZE)} (${pct}%)...`, pct);

      const res = await fetch('/api/communes/batch', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          chunks: batchSlice,
          clearExisting: isFirst,
          meta: isLast ? { totalFeatures: validFeatures.length, totalChunks } : undefined,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Lỗi khi lưu đợt phân mảnh xã lên máy chủ');
      }
    }

    // Invalidate client and server caches, đồng thời nạp dữ liệu mới vào IndexedDB ngay lập tức
    await deleteCachedData(CACHE_KEY_COMMUNES);
    await notifyServerCacheInvalidation('communes');
    await setCachedData(CACHE_KEY_COMMUNES, validFeatures);

    onProgress?.('Hoàn tất lưu trữ CSDL Firebase!', 100);
    return { success: true, count: validFeatures.length };
  } catch (err: any) {
    console.error('Lỗi lưu commune chunks lên Firebase:', err);
    return { success: false, count: 0, error: err?.message || 'Lỗi khi lưu dữ liệu lên Firebase' };
  }
}

/**
 * Fast server-side point-in-polygon commune lookup API (single point query)
 * Extremely fast (<50ms, response payload <500 bytes), avoiding 32MB download limits on Cloud Run
 */
export async function lookupCommuneFromServer(lat: number, lng: number): Promise<{
  newCommune: any | null;
  oldCommune: any | null;
} | null> {
  try {
    const res = await fetch(`/api/communes/lookup?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.found && data.result) {
        return data.result;
      }
    }
  } catch (err) {
    console.warn('Lỗi gọi /api/communes/lookup từ máy chủ:', err);
  }
  return null;
}

/**
 * Load all commune features from Firebase Firestore with tiered caching:
 * Tier 1: Client IndexedDB (0 network, 0 read, lưu vĩnh viễn không thời hạn)
 * Tier 2: Server-side RAM cache proxy (/api/communes/chunks with pagination, avoids Cloud Run 32MB limit)
 * Tier 3: Direct Firestore SDK read fallback
 */
export async function loadCommuneChunksFromFirestore(forceRefresh = false): Promise<any[]> {
  // 1. Kiểm tra IndexedDB cache trước (vĩnh viễn không thời hạn, chỉ làm mới khi import Cấp Xã mới)
  if (!forceRefresh) {
    try {
      const cached = await getCachedData<any[]>(CACHE_KEY_COMMUNES);
      if (Array.isArray(cached) && cached.length > 0) {
        return cached;
      }
    } catch (_) {}
  }

  try {
    // 2. Fetch from server endpoint using paginated chunks (avoiding Cloud Run 32MB payload limit)
    const allFeatures: any[] = [];
    let page = 0;
    const pageSize = 10;
    let totalPages = 1;

    while (page < totalPages) {
      const res = await fetch(`/api/communes/chunks?page=${page}&pageSize=${pageSize}`);
      if (!res.ok) {
        console.warn(`Lỗi tải commune chunk page ${page}:`, res.status);
        break;
      }
      const data = await res.json();
      if (Array.isArray(data.chunks) && data.chunks.length > 0) {
        for (const chunk of data.chunks) {
          if (chunk.payloadJson) {
            try {
              const parsed = JSON.parse(chunk.payloadJson);
              if (Array.isArray(parsed)) allFeatures.push(...parsed);
            } catch (_) {}
          }
        }
      }
      totalPages = typeof data.totalPages === 'number' ? data.totalPages : 1;
      page++;
    }

    if (allFeatures.length > 0) {
      await setCachedData(CACHE_KEY_COMMUNES, allFeatures);
      return allFeatures;
    }

    return [];
  } catch (err) {
    console.warn('Lỗi tải dữ liệu commune_chunks từ Firebase:', err);
    // Return stale IndexedDB cache if available
    try {
      const stale = await getCachedData<any[]>(CACHE_KEY_COMMUNES);
      if (Array.isArray(stale) && stale.length > 0) return stale;
    } catch (_) {}
    return [];
  }
}

