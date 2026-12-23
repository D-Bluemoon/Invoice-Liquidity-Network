import { createClientScopeFingerprint } from "./client-scope";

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
  storage?: "memory" | "localStorage";
  enabled?: boolean;
  /** Explicit namespace for shared storage. Defaults to a client-derived scope when supplied. */
  storageKey?: string;
  networkPassphrase?: string;
  contractId?: string;
  /** Advanced explicit override. Usually prefer networkPassphrase and contractId. */
  clientScope?: string;
}

export interface CacheOptions {
  bypass?: boolean;
  forceRefresh?: boolean;
}

export class Cache<T> {
  private cache: Map<string, CacheEntry<T>>;
  private config: {
    ttl: number;
    maxSize: number;
    storage: "memory" | "localStorage";
    enabled: boolean;
  };
  private stats: CacheStatistics;
  private readonly storageKey: string;
  private readonly clientScope: string | null;
  private readonly sharedStorageNamespace: boolean;

  constructor(config: CacheConfig) {
    this.config = {
      ttl: config.ttl,
      maxSize: config.maxSize ?? 1000,
      storage: config.storage ?? "memory",
      enabled: config.enabled ?? true,
    };
    const derivedScope = config.clientScope
      ?? (config.networkPassphrase !== undefined && config.contractId !== undefined
        ? createClientScopeFingerprint({
            networkPassphrase: config.networkPassphrase,
            contractId: config.contractId,
          })
        : null);
    this.clientScope = derivedScope;
    this.sharedStorageNamespace = config.storageKey !== undefined && derivedScope !== null;
    this.storageKey = config.storageKey
      ?? (derivedScope ? `iln_cache:${derivedScope}` : "iln_cache");
    this.cache = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      evictions: 0,
      hitRate: 0,
    };

    if (this.config.storage === "localStorage") {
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
      this.stats.hits++;
      this.updateHitRate();
      return entry.value;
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
      value,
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

    if (this.config.storage === "localStorage") {
      this.saveToStorage();
    }
  }

  delete(key: string): boolean {
    const deleted = this.cache.delete(key);
    if (deleted) {
      this.stats.deletes++;
      if (this.config.storage === "localStorage") {
        this.saveToStorage();
      }
    }
    return deleted;
  }

  clear(): void {
    this.cache.clear();
    if (this.config.storage === "localStorage") {
      if (this.sharedStorageNamespace) {
        this.saveToStorage(true);
      } else {
        localStorage.removeItem(this.storageKey);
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

    if (count > 0 && this.config.storage === "localStorage") {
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
    let lruKey: string | null = null;
    let lruTime = Infinity;
    let lruAccessCount = Infinity;

    for (const [key, entry] of this.cache.entries()) {
      if (
        entry.lastAccessedAt < lruTime
        || (entry.lastAccessedAt === lruTime && entry.accessCount < lruAccessCount)
      ) {
        lruTime = entry.lastAccessedAt;
        lruAccessCount = entry.accessCount;
        lruKey = key;
      }
    }

    if (lruKey) {
      this.cache.delete(lruKey);
      this.stats.evictions++;
    }
  }

  private updateHitRate(): void {
    const total = this.stats.hits + this.stats.misses;
    this.stats.hitRate = total > 0 ? this.stats.hits / total : 0;
  }

  private saveToStorage(clearScope = false): void {
    try {
      let persisted: [string, CacheEntry<T>, string?][] =
        Array.from(this.cache.entries()).map(([key, entry]) =>
          this.clientScope ? [key, entry, this.clientScope] : [key, entry]
        );

      if (this.sharedStorageNamespace) {
        const existing = localStorage.getItem(this.storageKey);
        if (existing) {
          const parsed = JSON.parse(existing) as [string, CacheEntry<T>, string?][];
          const preserved = parsed.filter(([, , scope]) =>
            scope !== this.clientScope
          );
          persisted = clearScope ? preserved : [...preserved, ...persisted];
        }
      }

      const serialized = JSON.stringify(persisted);
      localStorage.setItem(this.storageKey, serialized);
    } catch (error) {
      // Silently fail if localStorage is not available or quota exceeded
    }
  }

  private loadFromStorage(): void {
    try {
      const serialized = localStorage.getItem(this.storageKey);
      if (serialized) {
        const entries = JSON.parse(serialized) as [string, CacheEntry<T>, string?][];
        const now = Date.now();
        
        for (const [key, entry, scope] of entries) {
          if (this.clientScope && scope !== this.clientScope) continue;
          if (!this.clientScope && scope !== undefined) continue;
          // Only load non-expired entries
          if (entry.expiresAt > now) {
            this.cache.set(key, entry);
          }
        }
      }
    } catch (error) {
      // Silently fail if localStorage is not available
    }
  }

  getSize(): number {
    return this.cache.size;
  }

  getKeys(): string[] {
    return Array.from(this.cache.keys());
  }
}
