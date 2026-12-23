import { createLogger } from './logger';
import { detachSnapshot } from './snapshot';
import { assertNoMalformedTags, parseFromStorage, stringifyForStorage } from './storage-codec';

const logger = createLogger('cache');

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  createdAt: number;
  accessCount: number;
  lastAccessedAt: number;
}

export interface CacheStatistics {
  hits: number;
  misses: number;
  sets: number;
  deletes: number;
  evictions: number;
  hitRate: number;
}

export interface CacheConfig {
  ttl: number;
  maxSize?: number;
  storage?: 'memory' | 'localStorage';
  enabled?: boolean;
}

export interface CacheOptions {
  bypass?: boolean;
  forceRefresh?: boolean;
}

export class Cache<T> {
  private cache: Map<string, CacheEntry<T>>;
  private config: Required<CacheConfig>;
  private stats: CacheStatistics;
  private storageKey = 'iln_cache';
  private lastStorageError: Error | null = null;

  constructor(config: CacheConfig) {
    this.config = {
      ttl: config.ttl,
      maxSize: config.maxSize ?? 1000,
      storage: config.storage ?? 'memory',
      enabled: config.enabled ?? true,
    };
    this.cache = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      evictions: 0,
      hitRate: 0,
    };

    if (this.config.storage === 'localStorage') {
      this.loadFromStorage();
    }
  }

  get(key: string, options?: CacheOptions): T | null {
    if (!this.config.enabled || options?.bypass) {
      this.stats.misses++;
      this.updateHitRate();
      return null;
    }

    const entry = this.cache.get(key);
    const now = Date.now();

    if (!entry) {
      this.stats.misses++;
      this.updateHitRate();
      return null;
    }

    if (entry.expiresAt < now) {
      this.cache.delete(key);
      this.stats.misses++;
      this.updateHitRate();
      return null;
    }

    if (!options?.forceRefresh) {
      entry.accessCount++;
      entry.lastAccessedAt = now;
      // Move to the end of the Map's iteration order so it reads as most
      // recently used, independent of Date.now() millisecond resolution.
      this.cache.delete(key);
      this.cache.set(key, entry);
      this.stats.hits++;
      this.updateHitRate();
      // Hand back a detached snapshot so a caller that mutates its invoice
      // cannot rewrite what the next cache hit observes.
      return detachSnapshot(entry.value);
    }

    this.stats.misses++;
    this.updateHitRate();
    return null;
  }

  set(key: string, value: T, ttl?: number): void {
    if (!this.config.enabled) {
      return;
    }

    const now = Date.now();
    const entry: CacheEntry<T> = {
      // Store a canonical snapshot so mutating the caller's value afterwards
      // cannot change what later cache hits observe.
      value: detachSnapshot(value),
      expiresAt: now + (ttl ?? this.config.ttl),
      createdAt: now,
      accessCount: 0,
      lastAccessedAt: now,
    };

    // Evict if over size limit
    if (this.config.maxSize && this.cache.size >= this.config.maxSize) {
      this.evictLRU();
    }

    this.cache.set(key, entry);
    this.stats.sets++;

    if (this.config.storage === 'localStorage') {
      this.saveToStorage();
    }
  }

  delete(key: string): boolean {
    const deleted = this.cache.delete(key);
    if (deleted) {
      this.stats.deletes++;
      if (this.config.storage === 'localStorage') {
        this.saveToStorage();
      }
    }
    return deleted;
  }

  clear(): void {
    this.cache.clear();
    if (this.config.storage === 'localStorage') {
      try {
        localStorage.removeItem(this.storageKey);
        this.lastStorageError = null;
      } catch (error) {
        this.recordStorageError('Failed to clear cache in localStorage', error);
      }
    }
  }

  invalidate(pattern?: string): number {
    let count = 0;
    if (pattern) {
      const regex = new RegExp(pattern);
      for (const key of this.cache.keys()) {
        if (regex.test(key)) {
          this.cache.delete(key);
          count++;
        }
      }
    } else {
      count = this.cache.size;
      this.cache.clear();
    }

    if (count > 0 && this.config.storage === 'localStorage') {
      this.saveToStorage();
    }

    return count;
  }

  getStatistics(): CacheStatistics {
    return { ...this.stats };
  }

  resetStatistics(): void {
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      evictions: 0,
      hitRate: 0,
    };
  }

  private evictLRU(): void {
    // Map iteration order tracks recency (get() re-inserts touched entries
    // at the end), so the least recently used entry is simply the first one.
    const lruKey = this.cache.keys().next().value ?? null;

    if (lruKey) {
      this.cache.delete(lruKey);
      this.stats.evictions++;
    }
  }

  private updateHitRate(): void {
    const total = this.stats.hits + this.stats.misses;
    this.stats.hitRate = total > 0 ? this.stats.hits / total : 0;
  }

  private saveToStorage(): void {
    try {
      const serialized = stringifyForStorage(Array.from(this.cache.entries()));
      localStorage.setItem(this.storageKey, serialized);
      this.lastStorageError = null;
    } catch (error) {
      // The in-memory entry survives, but durability was not achieved — make
      // that visible instead of silently claiming the value was persisted.
      this.recordStorageError('Failed to persist cache to localStorage', error);
    }
  }

  private loadFromStorage(): void {
    let serialized: string | null = null;
    try {
      serialized = localStorage.getItem(this.storageKey);
      this.lastStorageError = null;
    } catch (error) {
      this.recordStorageError('Failed to read cache from localStorage', error);
      return;
    }

    if (!serialized) {
      return;
    }

    let entries: unknown;
    try {
      entries = parseFromStorage<unknown>(serialized);
    } catch (error) {
      this.recordStorageError('Failed to parse cache from localStorage', error);
      return;
    }

    if (!Array.isArray(entries)) {
      this.recordStorageError(
        'Failed to load cache from localStorage: payload is not a list',
        new Error('unexpected cache payload shape')
      );
      return;
    }

    const now = Date.now();
    for (const candidate of entries) {
      try {
        if (!Array.isArray(candidate) || candidate.length < 2) {
          continue;
        }
        const [key, entry] = candidate as [unknown, CacheEntry<T>];
        if (typeof key !== 'string' || entry === null || typeof entry !== 'object') {
          continue;
        }
        // Rejects entries whose payload still carries an unrevived BigInt tag.
        assertNoMalformedTags(entry);
        // Only load non-expired entries; TTL metadata is preserved verbatim.
        if (typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
          this.cache.set(key, entry);
        }
      } catch (error) {
        // A single unreadable entry must not discard the rest of the payload.
        logger.warn('Skipping unreadable cache entry', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private recordStorageError(message: string, error: unknown): void {
    const normalized =
      error instanceof Error ? error : new Error(error === undefined ? message : String(error));
    this.lastStorageError = normalized;
    logger.warn(message, { error: normalized.message });
  }

  /**
   * The most recent localStorage read/write failure, or `null` when the last
   * persistence attempt succeeded (or persistence is disabled). Callers that
   * care about durability can check this after a `set`.
   */
  getLastStorageError(): Error | null {
    return this.lastStorageError;
  }

  getSize(): number {
    return this.cache.size;
  }

  getKeys(): string[] {
    return Array.from(this.cache.keys());
  }
}
