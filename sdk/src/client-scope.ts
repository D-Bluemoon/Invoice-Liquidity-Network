export interface ClientScope {
  networkPassphrase: string;
  contractId: string;
}

export function createClientScopeFingerprint(scope: ClientScope): string {
  const stableId = `${scope.networkPassphrase}\u0000${scope.contractId}`;
  let hash = 0x811c9dc5;
  for (let index = 0; index < stableId.length; index++) {
    hash ^= stableId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
