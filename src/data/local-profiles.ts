/** Local profile metadata is independent of a cloud session. Never store credentials here. */
export interface LocalProfile {
  id: string
  cloudAccountId: string | null
  name?: string
  login?: string
  skipTransferPrompt?: boolean
  createdAt: number
  listsChangedAt?: number
  lastActivatedAt?: number
  lastCloudActivatedAt?: number
  /** Last successful guarded deletion-status confirmation; not an Auth proof. */
  deletionConfirmedAt?: number
}
export type WorkspaceMode = 'local' | 'cloud'
export interface LocalProfileRegistry {
  profiles: LocalProfile[]
  activeProfileId: string
  /** Optional for registries written by pre-AR-2 clients. Never an authorization proof. */
  workspaceMode?: WorkspaceMode
}
export function initializeProfiles(id: string, createdAt: number): LocalProfileRegistry {
  if (!id.trim() || !Number.isFinite(createdAt)) throw new Error('Valid local profile identity required')
  return { profiles: [{ id, cloudAccountId: null, createdAt }], activeProfileId: id, workspaceMode: 'local' }
}
export function activeProfile(registry: LocalProfileRegistry): LocalProfile {
  const profile = registry.profiles.find(p => p.id === registry.activeProfileId)
  if (!profile) throw new Error('Active local profile is missing')
  return profile
}
export function switchProfile(registry: LocalProfileRegistry, profileId: string, activatedAt?: number): LocalProfileRegistry {
  if (!registry.profiles.some(p => p.id === profileId)) throw new Error('Unknown local profile')
  const profiles = activatedAt === undefined ? registry.profiles : registry.profiles.map(p => p.id === profileId
    ? { ...p, lastActivatedAt: activatedAt } : p)
  return { ...registry, profiles, activeProfileId: profileId, workspaceMode: 'local' }
}

/** Restore only explicit intent; a cloud binding alone does not grant cloud mode. */
export function restoredWorkspaceMode(registry: LocalProfileRegistry | null, legacyMode?: string | null): WorkspaceMode {
  const profile = registry?.profiles.find(p => p.id === registry.activeProfileId)
  if (!profile?.cloudAccountId) return 'local'
  return registry?.workspaceMode === 'cloud' || (registry?.workspaceMode === undefined && legacyMode === 'no')
    ? 'cloud' : 'local'
}

/** Cloud activation takes priority over local activity. Old registries fall back to creation time. */
export function defaultArchiveRecipient(profiles: readonly LocalProfile[], activeProfileId: string, activeCloudAccount?: string | null): LocalProfile | undefined {
  const currentCloud = activeCloudAccount ? profiles.find(p => p.cloudAccountId === activeCloudAccount) : undefined
  if (currentCloud) return currentCloud
  const cloud = profiles.filter(p => p.cloudAccountId).sort((a, b) =>
    (b.lastCloudActivatedAt ?? b.createdAt) - (a.lastCloudActivatedAt ?? a.createdAt) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  return cloud[0] ?? profiles.find(p => p.id === activeProfileId) ?? [...profiles].sort((a, b) =>
    (b.lastActivatedAt ?? b.createdAt) - (a.lastActivatedAt ?? a.createdAt) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))[0]
}
/** Bind only an unclaimed profile, never reassign one account's data to another. */
export function bindProfile(registry: LocalProfileRegistry, profileId: string, verifiedAccountId: string): LocalProfileRegistry {
  if (!verifiedAccountId.trim()) throw new Error('Verified account required')
  const target = registry.profiles.find(p => p.id === profileId)
  if (!target) throw new Error('Unknown local profile')
  if (target.cloudAccountId && target.cloudAccountId !== verifiedAccountId) throw new Error('Profile belongs to another account')
  if (registry.profiles.some(p => p.id !== profileId && p.cloudAccountId === verifiedAccountId)) throw new Error('Account already has a local profile')
  return { ...registry, profiles: registry.profiles.map(p => p.id === profileId ? { ...p, cloudAccountId: verifiedAccountId } : p) }
}
export const MAX_LOCAL_PROFILES = 10

export class LocalProfileLimitError extends Error {
  constructor() {
    super('На устройстве уже 10 локальных профилей. Удалите ненужную локальную копию или войдите в уже привязанный аккаунт.')
  }
}

export function sortProfiles(profiles: readonly LocalProfile[]): LocalProfile[] {
  return [...profiles].sort((a, b) => (b.listsChangedAt ?? b.createdAt) - (a.listsChangedAt ?? a.createdAt)
    || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

/** Never reuse an existing profile ID or silently replace its contents. */
export function addProfile(registry: LocalProfileRegistry, profile: LocalProfile, replacingId?: string): LocalProfileRegistry {
  const replacing = !!profile.cloudAccountId && registry.profiles.some(p => p.id === replacingId && !p.cloudAccountId)
  if (registry.profiles.length >= MAX_LOCAL_PROFILES + Number(replacing)) throw new LocalProfileLimitError()
  if (!profile.id.trim() || registry.profiles.some(p => p.id === profile.id)) throw new Error('Duplicate or empty local profile ID')
  if (!Number.isFinite(profile.createdAt)) throw new Error('Valid profile creation timestamp required')
  if (profile.cloudAccountId !== null && !profile.cloudAccountId.trim()) throw new Error('Valid cloud account identity required')
  if (profile.cloudAccountId && registry.profiles.some(p => p.cloudAccountId === profile.cloudAccountId)) throw new Error('Duplicate cloud account')
  return { ...registry, profiles: [...registry.profiles, profile], activeProfileId: profile.id, workspaceMode: 'local' }
}
/** Metadata-only removal. The caller must confirm and safely purge scoped data first. */
export function removeProfileMetadata(registry: LocalProfileRegistry, profileId: string): LocalProfileRegistry {
  if (!registry.profiles.some(p => p.id === profileId)) throw new Error('Unknown local profile')
  const profiles = registry.profiles.filter(p => p.id !== profileId)
  if (!profiles.length) throw new Error('Cannot remove the last local profile')
  return { ...registry, profiles, activeProfileId: registry.activeProfileId === profileId ? profiles[0].id : registry.activeProfileId,
    workspaceMode: registry.activeProfileId === profileId ? 'local' : registry.workspaceMode }
}

export function profileName(profile: LocalProfile, index: number): string {
  return profile.cloudAccountId ? (profile.login || 'Аккаунт') : (profile.name || (index === 0 ? 'Мои покупки' : `Локальный профиль ${index + 1}`))
}
