import 'server-only'
import { isAdminPortal } from '@/lib/platform/admin'
import { isPlatformAuthConfigured } from '@/lib/platform/auth'
import { shouldRenderTengriDesktop } from '@/lib/tengri/desktop-gate'
import { isTengriControlPlaneConfigured } from '@/lib/tengri/grpc'

export function landingSurface() {
  if (isAdminPortal()) return 'admin'
  return shouldRenderTengriDesktop(isPlatformAuthConfigured(), isTengriControlPlaneConfigured()) ? 'tengri' : 'public'
}
