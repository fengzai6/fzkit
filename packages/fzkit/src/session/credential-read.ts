import type { Credential, CredentialSnapshot } from './index';

export const readWithRefreshHandler = Symbol.for('fzkit.session.readWithRefreshHandler');

export type RefreshFailureHandler = (error: unknown) => never;

export function readCredential(credential: Credential, onRefreshFailure: RefreshFailureHandler) {
  const read: Credential['getCredential'] & {
    [readWithRefreshHandler]?: (handler: RefreshFailureHandler) => Promise<CredentialSnapshot>;
  } = credential.getCredential;
  const readWithHandler = read[readWithRefreshHandler];
  return readWithHandler ? readWithHandler(onRefreshFailure) : read.call(credential);
}
