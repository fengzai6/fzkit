import type { Credential, CredentialSnapshot } from './index';

export const readWithRefreshHandler = Symbol.for('fzkit.session.readWithRefreshHandler');
export const checkCredentialActive = Symbol.for('fzkit.session.checkActive');

export function assertCredentialActive(credential: Credential) {
  const read: Credential['getCredential'] & { [checkCredentialActive]?: () => void } =
    credential.getCredential;
  read[checkCredentialActive]?.();
}

export type RefreshFailureHandler = (error: unknown) => never;

export function readCredential(credential: Credential, onRefreshFailure: RefreshFailureHandler) {
  const read: Credential['getCredential'] & {
    [readWithRefreshHandler]?: (handler: RefreshFailureHandler) => Promise<CredentialSnapshot>;
  } = credential.getCredential;
  const readWithHandler = read[readWithRefreshHandler];
  return readWithHandler ? readWithHandler(onRefreshFailure) : read.call(credential);
}
