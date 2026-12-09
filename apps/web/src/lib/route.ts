export type Route =
  | { screen: 'list' }
  | { screen: 'new' }
  /** 「録音から新しい曲」 (S1 → S3, PC only; docs/audio-integration-plan.md §4). */
  | { screen: 'import' }
  | { screen: 'edit'; songId: string }
  | { screen: 'view'; songId: string }
  /**
   * A setlist (#178): `#/set/<id>` lists its songs; `#/set/<id>/<n>`
   * plays its n-th song (1-based).
   */
  | { screen: 'set'; setId: string; at?: number };

const LIST: Route = { screen: 'list' };

/** '#view'（M6 のブックマーク）・空・不明・壊れた ID はすべて一覧に倒す */
export function parseRoute(hash: string): Route {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const parts = body.split('/');
  if (parts[0] !== '') return LIST;
  if (parts[1] === 'new' && parts.length === 2) return { screen: 'new' };
  if (parts[1] === 'import' && parts.length === 2) return { screen: 'import' };
  if ((parts[1] === 'edit' || parts[1] === 'view') && parts.length === 3) {
    let songId: string;
    try {
      songId = decodeURIComponent(parts[2]);
    } catch {
      return LIST;
    }
    if (songId === '') return LIST;
    return { screen: parts[1], songId };
  }
  if (parts[1] === 'set' && (parts.length === 3 || parts.length === 4)) {
    let setId: string;
    try {
      setId = decodeURIComponent(parts[2]);
    } catch {
      return LIST;
    }
    if (setId === '') return LIST;
    if (parts.length === 3) return { screen: 'set', setId };
    if (!/^[1-9]\d{0,3}$/.test(parts[3])) return LIST;
    return { screen: 'set', setId, at: Number(parts[3]) };
  }
  return LIST;
}

export function routeHash(route: Route): string {
  switch (route.screen) {
    case 'list':
      return '#/';
    case 'new':
      return '#/new';
    case 'import':
      return '#/import';
    case 'edit':
      return `#/edit/${encodeURIComponent(route.songId)}`;
    case 'view':
      return `#/view/${encodeURIComponent(route.songId)}`;
    case 'set':
      return `#/set/${encodeURIComponent(route.setId)}${route.at ? `/${route.at}` : ''}`;
  }
}
