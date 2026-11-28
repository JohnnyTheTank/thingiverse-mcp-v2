import type {
  Category,
  Collection,
  Comment,
  FileInfo,
  ImageInfo,
  Make,
  Tag,
  ThingDetail,
  ThingSummary,
  User,
  UserSummary,
} from './schemas.js';

/** Raw API objects are loosely typed; these helpers read fields defensively. */
type Raw = Record<string, unknown>;

const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim() === '' ? undefined : v;
  if (typeof v === 'number') return String(v);
  return undefined;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return undefined;
}

/** Drop undefined keys so structuredContent stays compact. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function truncate(text: string | undefined, max: number | undefined): string | undefined {
  if (!text || !max || text.length <= max) return text;
  return `${text.slice(0, max)}… [truncated, ${text.length - max} more characters]`;
}

export function toUserSummary(raw: unknown): UserSummary | undefined {
  if (!isObj(raw)) return undefined;
  const username = str(raw.name) ?? str(raw.username);
  if (!username) return undefined;
  const fullName = str(raw.full_name) ?? [str(raw.first_name), str(raw.last_name)].filter(Boolean).join(' ');
  return compact({
    id: num(raw.id),
    username,
    display_name: fullName || undefined,
    url: str(raw.public_url),
    thumbnail: str(raw.thumbnail),
  });
}

export function toUser(raw: unknown): User {
  const r = isObj(raw) ? raw : {};
  return compact({
    ...(toUserSummary(r) ?? { username: 'unknown' }),
    bio: str(r.bio),
    location: str(r.location),
    registered: str(r.registered),
    last_active: str(r.last_active),
    follower_count: num(r.count_of_followers),
    following_count: num(r.count_of_following),
    design_count: num(r.count_of_designs),
    collection_count: num(r.count_of_collections),
    make_count: num(r.count_of_makes),
    like_count: num(r.count_of_likes),
  });
}

export function toThingSummary(raw: unknown): ThingSummary {
  const r = isObj(raw) ? raw : {};
  return compact({
    id: num(r.id) ?? 0,
    name: str(r.name) ?? '(untitled)',
    url: str(r.public_url),
    thumbnail: str(r.thumbnail) ?? str(r.preview_image),
    creator: toUserSummary(r.creator),
    like_count: num(r.like_count),
    collect_count: num(r.collect_count),
    make_count: num(r.make_count),
    is_published: bool(r.is_published),
    is_wip: bool(r.is_wip),
  });
}

export function toThingDetail(raw: unknown, opts: { maxTextLength?: number } = {}): ThingDetail {
  const r = isObj(raw) ? raw : {};
  const tags = Array.isArray(r.tags)
    ? r.tags.map((t) => (isObj(t) ? str(t.name) : str(t))).filter((t): t is string => Boolean(t))
    : undefined;
  return compact({
    ...toThingSummary(r),
    description: truncate(str(r.description), opts.maxTextLength),
    instructions: truncate(str(r.instructions), opts.maxTextLength),
    details: truncate(str(r.details), opts.maxTextLength),
    license: str(r.license),
    allows_derivatives: bool(r.allows_derivatives),
    is_derivative: bool(r.is_derivative),
    added: str(r.added),
    modified: str(r.modified),
    download_count: num(r.download_count),
    view_count: num(r.view_count),
    comment_count: num(r.comment_count),
    remix_count: num(r.remix_count),
    file_count: num(r.file_count),
    tags: tags?.length ? tags : undefined,
  });
}

export function toFile(raw: unknown): FileInfo {
  const r = isObj(raw) ? raw : {};
  return compact({
    id: num(r.id) ?? 0,
    name: str(r.name) ?? '(unnamed)',
    size_bytes: num(r.size),
    formatted_size: str(r.formatted_size),
    date: str(r.date),
    download_count: num(r.download_count),
    thumbnail: str(r.thumbnail),
    public_url: str(r.public_url),
  });
}

function imageSize(sizes: unknown, type: string, size: string): string | undefined {
  if (!Array.isArray(sizes)) return undefined;
  const hit = sizes.find((s) => isObj(s) && s.type === type && s.size === size);
  return isObj(hit) ? str(hit.url) : undefined;
}

export function toImage(raw: unknown): ImageInfo {
  const r = isObj(raw) ? raw : {};
  return compact({
    id: num(r.id) ?? 0,
    name: str(r.name),
    url: str(r.url),
    large_url: imageSize(r.sizes, 'display', 'large'),
    thumbnail: imageSize(r.sizes, 'thumb', 'medium') ?? imageSize(r.sizes, 'thumb', 'large'),
  });
}

export function toMake(raw: unknown): Make {
  const r = isObj(raw) ? raw : {};
  const thing = isObj(r.thing) ? r.thing : undefined;
  const thingId = thing ? num(thing.id) : undefined;
  return compact({
    id: num(r.id) ?? 0,
    name: str(r.name),
    url: str(r.public_url),
    thumbnail: str(r.thumbnail),
    description: truncate(str(r.description), 500),
    added: str(r.added),
    like_count: num(r.like_count),
    creator: toUserSummary(r.creator),
    thing: thingId !== undefined ? compact({ id: thingId, name: str(thing?.name) }) : undefined,
  });
}

export function toComment(raw: unknown): Comment {
  const r = isObj(raw) ? raw : {};
  const parent = num(r.parent_id);
  return compact({
    id: num(r.id) ?? 0,
    body: str(r.body) ?? '',
    added: str(r.added),
    parent_id: parent === undefined || parent === 0 ? undefined : parent,
    author: toUserSummary(r.user),
  });
}

export function toCollection(raw: unknown): Collection {
  const r = isObj(raw) ? raw : {};
  return compact({
    id: num(r.id) ?? 0,
    name: str(r.name) ?? '(untitled)',
    description: str(r.description),
    url: str(r.absolute_url) ?? str(r.public_url),
    thumbnail: str(r.thumbnail),
    thing_count: num(r.count),
    added: str(r.added),
    modified: str(r.modified),
    creator: toUserSummary(r.creator),
  });
}

export function toCategory(raw: unknown): Category {
  const r = isObj(raw) ? raw : {};
  const children = Array.isArray(r.children)
    ? r.children.filter(isObj).map((c) => compact({ name: str(c.name) ?? '', slug: str(c.slug) }))
    : undefined;
  return compact({
    name: str(r.name) ?? '',
    slug: str(r.slug) ?? slugFromUrl(str(r.url)),
    count: num(r.count),
    url: str(r.url),
    children: children?.length ? children : undefined,
  });
}

export function toTag(raw: unknown): Tag {
  const r = isObj(raw) ? raw : {};
  return compact({ name: str(r.name) ?? str(r.tag) ?? '', count: num(r.count) });
}

function slugFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = url.match(/\/categories\/([^/?#]+)/);
  return m?.[1];
}
