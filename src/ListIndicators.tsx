export type ListKind = 'oneoff' | 'permanent'
export type CloudStatus = 'connected' | 'paused' | 'signed-out'

export const listKindLabels: Record<ListKind, string> = {
  oneoff: 'Разовый',
  permanent: 'Постоянный',
}

export function ListIndicators({ cloudStatus }: { kind?: ListKind; cloudStatus?: CloudStatus; decorative?: boolean }) {
  const paused = cloudStatus !== 'connected'
  return <span className="list-indicators">
    {cloudStatus && <svg role="img" aria-label={paused ? 'Облачный список, синхронизация приостановлена' : 'Облачный список'}
      viewBox="0 0 24 24">
      <path d="M6 19a4.5 4.5 0 0 1-.5-8.97 6.5 6.5 0 0 1 12.48 1.45A3.8 3.8 0 0 1 18 19Z"/>
      {paused && <path d="M10 12v4m4-4v4"/>}
    </svg>}
  </span>
}
