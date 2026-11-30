import { z } from 'zod';

const endpoint = z
  .string()
  .max(1024)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password)
      return false;
    return (
      (url.hostname === 'fcm.googleapis.com' &&
        (url.pathname.startsWith('/wp/') ||
          url.pathname.startsWith('/fcm/send/'))) ||
      url.hostname === 'updates.push.services.mozilla.com' ||
      url.hostname.endsWith('.push.apple.com') ||
      url.hostname.endsWith('.notify.windows.com')
    );
  }, 'Unsupported browser push endpoint');

export const PushActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('enable'),
    endpoint,
    keys: z.object({
      auth: z.string().regex(/^[\w-]{22}$/),
      p256dh: z.string().regex(/^[\w-]{87}$/),
    }),
  }),
  z.object({ action: z.literal('status'), endpoint }),
  z.object({ action: z.literal('disable'), endpoint }),
]);

export type PushAction = z.infer<typeof PushActionSchema>;
