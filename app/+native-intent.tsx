import { captureNativeGuardianInvitationUrl } from '../features/families/utils/guardian-invitation-security';

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  return captureNativeGuardianInvitationUrl(path);
}
