/**
 * SDK Offline Support
 *
 * Provides offline detection, transaction queuing, and auto-submit on reconnect.
 */

import { createClientScopeFingerprint } from "./client-scope";
import { ILNError, InvalidStateError, NotFoundError } from './errors';
import { createLogger } from './logger';
import { assertNoMalformedTags, parseFromStorage, stringifyForStorage } from './storage-codec';


const logger = createLogger('offline');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OfflineQueueItem {
  id: string;
  operation: string;
  params: unknown;
  timestamp: number;
  retries: number;
  maxRetries: number;
  status: 'pending' | 'submitting' | 'failed' | 'completed';
  error?: string;
  /** Stable network-and-contract fingerprint; absent only on legacy/unscoped records. */
  clientScope?: string;
}

export interface OfflineConfig {
  /** Maximum number of retries for failed submissions */
  maxRetries?: number;
  /** Delay between retries in milliseconds */
  retryDelayMs?: number;
  /** Maximum queue size */
  maxQueueSize?: number;
  /** Storage key for persistence */
  storageKey?: string;
  /**
   * Custom storage adapter (defaults to localStorage).
   * An explicit storageKey is shared across all managers that use the same adapter/key;
   * queue records are still isolated and processed only when their clientScope matches.
   */
  storage?: OfflineStorage;
  networkPassphrase?: string;
  contractId?: string;
  /** Advanced explicit override. Usually prefer networkPassphrase and contractId. */
  clientScope?: string;
}

export interface OfflineStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OfflineState {
  isOnline: boolean;
  queueSize: number;
  pendingCount: number;
  failedCount: number;
}

export type StateChangeCallback = (state: OfflineState) => void;
export type SubmitCallback = (item: OfflineQueueItem) => Promise<boolean>;

/**
 * Thrown by SDK write methods when the offline queue is enabled and the
 * client is currently offline. Catch this error to present a "queued" state
 * to the user — the operation will be retried automatically when connectivity
 * is restored.
 */
export class OfflineQueuedError extends ILNError {
  public readonly item: OfflineQueueItem;

  constructor(item: OfflineQueueItem) {
    super(
      `Operation "${item.operation}" queued for submission when back online (id: ${item.id})`,
      'OFFLINE_QUEUED',
      'The operation was stored and will be submitted automatically when connectivity returns. Track it via the offline manager using `error.item.id`.',
      { retryable: false, context: { itemId: item.id, operation: item.operation } }
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'OfflineQueuedError';
    this.item = item;
  }
}

// ---------------------------------------------------------------------------
// Default Configuration
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: Omit<Required<OfflineConfig>, 'storage'> = {
  maxRetries: 3,
  retryDelayMs: 5000,
  maxQueueSize: 100,
  storageKey: 'iln_offline_queue',
};

function createMemoryStorage(): OfflineStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };
}

function isQueueItem(value: unknown): value is OfflineQueueItem {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && typeof item.operation === 'string';
}

// ---------------------------------------------------------------------------
// OfflineManager
// ---------------------------------------------------------------------------

export class OfflineManager {
  private queue: OfflineQueueItem[] = [];
  private config: Required<OfflineConfig>;
  private isOnline: boolean =
    typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
      ? navigator.onLine
      : true;
  private listeners: Set<StateChangeCallback> = new Set();
  private submitCallback: SubmitCallback | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly clientScope: string | null;

  constructor(config: OfflineConfig = {}) {
    const storage =
      config.storage ??
      (typeof localStorage !== 'undefined' ? localStorage : createMemoryStorage());
    this.config = { ...DEFAULT_CONFIG, storage, ...config };
    this.clientScope = config.clientScope
      ?? (config.networkPassphrase && config.contractId
        ? createClientScopeFingerprint({
            networkPassphrase: config.networkPassphrase,
            contractId: config.contractId,
          })
        : null);
    if (this.clientScope && config.storageKey === undefined) {
      this.config.storageKey = `iln_offline_queue:${this.clientScope}`;
    }


  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Register a callback to submit queued items when online.
   */
  onSubmit(callback: SubmitCallback): void {
    this.submitCallback = callback;
  }

  /**
   * Subscribe to state changes.
   */
  onStateChange(callback: StateChangeCallback): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  /**
   * Get current offline state.
   */
  getState(): OfflineState {
    return {
      isOnline: this.isOnline,
      queueSize: this.queue.length,
      pendingCount: this.queue.filter((i) => i.status === 'pending').length,
      failedCount: this.queue.filter((i) => i.status === 'failed').length,
    };
  }

  /**
   * Enqueue an operation for later submission.
   */
  enqueue(operation: string, params: unknown): OfflineQueueItem {
    if (this.queue.length >= this.config.maxQueueSize) {
      throw new InvalidStateError(`Queue is full (max ${this.config.maxQueueSize} items)`);
    }

    const item: OfflineQueueItem = {
      id: this.generateId(),
      operation,
      params,
      timestamp: Date.now(),
      retries: 0,
      maxRetries: this.config.maxRetries,
      status: "pending",
      ...(this.clientScope ? { clientScope: this.clientScope } : {}),
    };

    this.queue.push(item);
    this.saveQueue();
    this.notifyListeners();

    logger.debug(`Enqueued operation: ${operation} (id: ${item.id})`);
    return item;
  }

  /**
   * Manually trigger processing of the queue.
   */
  async processQueue(): Promise<void> {
    if (!this.isOnline || !this.submitCallback) {
      return;
    }

    const pending = this.queue.filter((item) =>
      item.status === "pending"
      && (!this.clientScope || item.clientScope === this.clientScope)
    );

    for (const item of pending) {
      if (!this.isOnline) break;

      item.status = 'submitting';
      this.notifyListeners();

      try {
        const success = await this.submitCallback(item);
        if (success) {
          item.status = 'completed';
          logger.debug(`Successfully submitted: ${item.operation} (id: ${item.id})`);
        } else {
          this.handleFailedSubmission(item, 'Submission returned false');
        }
      } catch (error) {
        this.handleFailedSubmission(item, String(error));
      }

      this.saveQueue();
      this.notifyListeners();
    }

    // Clean up completed items
    this.queue = this.queue.filter((i) => i.status !== 'completed');
    this.saveQueue();
    this.notifyListeners();
  }

  /**
   * Retry a specific failed item.
   */
  async retryItem(id: string): Promise<void> {
    const item = this.queue.find((i) => i.id === id && i.status === 'failed');
    if (!item) {
      throw new NotFoundError(`Item ${id} not found or not in failed state`);
    }

    item.status = 'pending';
    item.retries = 0;
    item.error = undefined;
    this.saveQueue();
    this.notifyListeners();

    await this.processQueue();
  }

  /**
   * Remove an item from the queue.
   */
  removeItem(id: string): boolean {
    const index = this.queue.findIndex((i) => i.id === id);
    if (index === -1) return false;

    this.queue.splice(index, 1);
    this.saveQueue();
    this.notifyListeners();
    return true;
  }

  /**
   * Clear all items from the queue.
   */
  clearQueue(): void {
    this.queue = [];
    this.saveQueue();
    this.notifyListeners();
  }

  /**
   * Get all items in the queue.
   */
  getQueue(): ReadonlyArray<OfflineQueueItem> {
    return [...this.queue];
  }

  /**
   * Check if the SDK is currently online.
   */
  getIsOnline(): boolean {
    return this.isOnline;
  }

  /**
   * Manually set online status.
   */
  setOnline(online: boolean): void {
    if (this.isOnline === online) return;

    this.isOnline = online;
    this.notifyListeners();

    if (online) {
      logger.info('SDK is back online, processing queue...');
      this.processQueue();
    } else {
      logger.info('SDK is offline, operations will be queued');
    }
  }

  /**
   * Export queue data for persistence or debugging.
   */
  exportData(): { queue: ReadonlyArray<OfflineQueueItem>; state: OfflineState } {
    return {
      queue: this.getQueue(),
      state: this.getState(),
    };
  }

  /**
   * Cleanup resources.
   */
  destroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
      window.removeEventListener('offline', this.handleOffline);
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    this.listeners.clear();
  }

  // ── Private Methods ───────────────────────────────────────────────────────

  private handleOnline = (): void => {
    this.setOnline(true);
  };

  private handleOffline = (): void => {
    this.setOnline(false);
  };

  private setupEventListeners(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
      window.addEventListener('offline', this.handleOffline);
    }
  }

  private handleFailedSubmission(item: OfflineQueueItem, error: string): void {
    item.retries++;
    item.error = error;

    if (item.retries >= item.maxRetries) {
      item.status = 'failed';
      logger.error(`Failed to submit ${item.operation} after ${item.retries} retries: ${error}`);
    } else {
      item.status = 'pending';
      logger.warn(`Retry ${item.retries}/${item.maxRetries} for ${item.operation}: ${error}`);

      // Schedule retry
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.processQueue();
      }, this.config.retryDelayMs);
    }
  }

  private generateId(): string {
    return `offline_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  private loadQueue(): void {
    let stored: string | null = null;
    try {
      stored = this.config.storage.getItem(this.config.storageKey);
    } catch (error) {
      logger.error(`Failed to read queue from storage: ${error}`);
      this.queue = [];
      return;
    }

    if (!stored) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = parseFromStorage<unknown>(stored);

    } catch (error) {
      logger.error(`Failed to load queue from storage: ${error}`);
      this.queue = [];
      return;
    }

    if (!Array.isArray(parsed)) {
      logger.error('Failed to load queue from storage: payload is not a list');
      this.queue = [];
      return;
    }

    const items: OfflineQueueItem[] = [];
    for (const candidate of parsed) {
      try {
        // Rejects items whose params still carry an unrevived BigInt tag.
        assertNoMalformedTags(candidate);
        if (isQueueItem(candidate)) {
          items.push(candidate);
        } else {
          logger.warn('Skipping offline queue item with an invalid shape');
        }
      } catch (error) {
        // One unreadable item must not discard the rest of the queue.
        logger.warn('Skipping offline queue item with malformed BigInt data', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.queue = items;
    logger.debug(`Loaded ${this.queue.length} items from storage`);
  }

  private saveQueue(): void {
    try {
      let persisted = this.queue;
      const existing = this.config.storage.getItem(this.storageKey);
      if (existing) {
        const parsed = parseFromStorage<OfflineQueueItem[]>(existing);
        if (Array.isArray(parsed)) {
          if (this.clientScope) {
            const preserved = parsed.filter((item) =>
              item.clientScope === undefined || item.clientScope !== this.clientScope
            );
            persisted = [...preserved, ...this.queue];
          } else {
            const preserved = parsed.filter((item) => item.clientScope !== undefined);
            persisted = [...preserved, ...this.queue];
          }
        }
      }
      this.config.storage.setItem(this.storageKey, stringifyForStorage(persisted));

    } catch (error) {
      // The queue stays usable in memory; the failure is surfaced so callers
      // do not assume the item was durably accepted.
      logger.error(`Failed to save queue to storage: ${error}`);
    }
  }

  private notifyListeners(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (error) {
        logger.error(`Error in state change listener: ${error}`);
      }
    }
  }
}
