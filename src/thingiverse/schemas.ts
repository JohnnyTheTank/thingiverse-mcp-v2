import { z } from 'zod';

/**
 * Compact output shapes. Raw Thingiverse objects are large; these keep only the fields an
 * assistant needs, which keeps tool results small and their `outputSchema` stable.
 */

export const UserSummary = z.object({
  id: z.number().optional(),
  username: z.string(),
  display_name: z.string().optional(),
  url: z.string().optional(),
  thumbnail: z.string().optional(),
});

export const User = UserSummary.extend({
  bio: z.string().optional(),
  location: z.string().optional(),
  registered: z.string().optional(),
  last_active: z.string().optional(),
  follower_count: z.number().optional(),
  following_count: z.number().optional(),
  design_count: z.number().optional(),
  collection_count: z.number().optional(),
  make_count: z.number().optional(),
  like_count: z.number().optional(),
});

export const ThingSummary = z.object({
  id: z.number(),
  name: z.string(),
  url: z.string().optional(),
  thumbnail: z.string().optional(),
  creator: UserSummary.optional(),
  like_count: z.number().optional(),
  collect_count: z.number().optional(),
  make_count: z.number().optional(),
  is_published: z.boolean().optional(),
  is_wip: z.boolean().optional(),
});

export const Tag = z.object({
  name: z.string(),
  count: z.number().optional(),
});

export const Category = z.object({
  name: z.string(),
  slug: z.string().optional(),
  count: z.number().optional(),
  url: z.string().optional(),
  children: z.array(z.object({ name: z.string(), slug: z.string().optional() })).optional(),
});

export const FileInfo = z.object({
  id: z.number(),
  name: z.string(),
  size_bytes: z.number().optional(),
  formatted_size: z.string().optional(),
  date: z.string().optional(),
  download_count: z.number().optional(),
  thumbnail: z.string().optional(),
  public_url: z.string().optional(),
});

export const ImageInfo = z.object({
  id: z.number(),
  name: z.string().optional(),
  url: z.string().optional(),
  large_url: z.string().optional(),
  thumbnail: z.string().optional(),
});

export const ThingDetail = ThingSummary.extend({
  description: z.string().optional(),
  instructions: z.string().optional(),
  details: z.string().optional(),
  license: z.string().optional(),
  allows_derivatives: z.boolean().optional(),
  is_derivative: z.boolean().optional(),
  added: z.string().optional(),
  modified: z.string().optional(),
  download_count: z.number().optional(),
  view_count: z.number().optional(),
  comment_count: z.number().optional(),
  remix_count: z.number().optional(),
  file_count: z.number().optional(),
  tags: z.array(z.string()).optional(),
  files: z.array(FileInfo).optional(),
  images: z.array(ImageInfo).optional(),
  categories: z.array(Category).optional(),
});

export const Make = z.object({
  id: z.number(),
  name: z.string().optional(),
  url: z.string().optional(),
  thumbnail: z.string().optional(),
  description: z.string().optional(),
  added: z.string().optional(),
  like_count: z.number().optional(),
  creator: UserSummary.optional(),
  thing: z.object({ id: z.number(), name: z.string().optional() }).optional(),
});

export const Comment = z.object({
  id: z.number(),
  body: z.string(),
  added: z.string().optional(),
  parent_id: z.number().nullable().optional(),
  author: UserSummary.optional(),
});

export const Collection = z.object({
  id: z.number(),
  name: z.string(),
  description: z.string().optional(),
  url: z.string().optional(),
  thumbnail: z.string().optional(),
  thing_count: z.number().optional(),
  added: z.string().optional(),
  modified: z.string().optional(),
  creator: UserSummary.optional(),
});

export const Pagination = {
  page: z.number(),
  per_page: z.number(),
  next_page: z
    .number()
    .nullable()
    .describe('Pass as `page` to get the next page; null when there are no more.'),
  total: z.number().optional(),
};

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), ...Pagination });
}

export const License = z.enum(['cc', 'cc-sa', 'cc-nd', 'cc-nc-sa', 'cc-nc-nd', 'pd0', 'gpl', 'lgpl', 'bsd']);

export type UserSummary = z.infer<typeof UserSummary>;
export type User = z.infer<typeof User>;
export type ThingSummary = z.infer<typeof ThingSummary>;
export type ThingDetail = z.infer<typeof ThingDetail>;
export type FileInfo = z.infer<typeof FileInfo>;
export type ImageInfo = z.infer<typeof ImageInfo>;
export type Make = z.infer<typeof Make>;
export type Comment = z.infer<typeof Comment>;
export type Collection = z.infer<typeof Collection>;
export type Category = z.infer<typeof Category>;
export type Tag = z.infer<typeof Tag>;
