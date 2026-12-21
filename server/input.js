import { z } from 'zod';
import { Temporal } from '@js-temporal/polyfill';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success)
    throw new HttpError(
      400,
      result.error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; '),
    );
  return result.data;
}
export const text = (max) => z.string().trim().max(max);
export const name = (max) => text(max).min(1);
export const snowflake = z.string().regex(/^[0-9]{17,20}$/, 'Expected a Discord ID');
export const uuid = z.uuid();
export const zone = z
  .string()
  .max(100)
  .refine((value) => {
    try {
      return /^[A-Za-z]/.test(value) && Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
    } catch {
      return false;
    }
  }, 'Expected an IANA time zone');
export const date = z
  .string()
  .regex(/^20\d\d-\d\d-\d\d$/)
  .refine((value) => {
    try {
      return Temporal.PlainDate.from(value).toString() === value;
    } catch {
      return false;
    }
  }, 'Expected a valid date (2000–2099)');
export const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const instant = z.iso
  .datetime({ precision: -1 })
  .or(z.iso.datetime({ precision: 0 }))
  .or(z.iso.datetime({ precision: 3 }))
  .refine((value) => /^20\d\d-/.test(value), 'Expected a UTC instant in 2000–2099')
  .transform((value) => new Date(value));
export const duration = z.number().int().min(1).max(1440);
export const startNumber = z.number().int().min(0).max(1000000);
export const status = z.enum(['setup', 'active', 'paused', 'ended']);
export const rule = z
  .strictObject({
    effective: date,
    firstDate: date,
    localTime: time,
    timezone: zone.default('America/Chicago'),
    honorsDst: z.boolean().default(true),
    duration,
    pattern: z.enum(['weekly', 'biweekly', 'monthly', 'manual']),
    ordinal: z
      .union([z.literal(-1), z.number().int().min(1).max(5)])
      .nullable()
      .default(null),
  })
  .refine(
    (r) => r.firstDate >= r.effective && (r.pattern === 'monthly') === (r.ordinal !== null),
    'First date must be on or after effective date; monthly rules require an ordinal',
  );
const flag = z.boolean().default(false);
const optionalId = snowflake.or(z.literal('')).default('');
export const obsidianFolder = z
  .string()
  .max(500)
  .refine(
    (value) => !/[/\\:\x00]/.test(value) && !['.', '..'].includes(value.trim()),
    'Expected a single directory name',
  )
  .default('');
export const settings = z.strictObject({
  mode: z.enum(['off', 'full', 'recording-cleanup-only']).default('off'),
  updateNextTitle: flag,
  updateNextTeaser: flag,
  foundryPosting: flag,
  prepDelivery: flag,
  notesDelivery: flag,
  titlePrefix: text(160).default(''),
  fixedTeaser: z.string().max(4000).default(''),
  obsidianFolder,
  foundryWorld: text(300).default(''),
  guildId: optionalId,
  schedulingChannelId: optionalId,
  notesChannelId: optionalId,
  recordingChannelId: z.string().trim().pipe(optionalId).default(''),
}).refine((s) => s.mode !== 'full' || Boolean(s.obsidianFolder.trim()), {
  path: ['obsidianFolder'],
  message: 'Enter an Obsidian campaign folder for full processing',
}).refine((s) => !s.foundryPosting || Boolean(s.foundryWorld), {
  path: ['foundryWorld'],
  message: 'Enter a Foundry world ID when posting is enabled',
});
export const settingsView = (stored) => {
  const { driveFolder, foundryServer, ...current } = stored;
  return current;
};
export const metadata = {
  name: name(120),
  shortName: name(32),
  system: name(100),
  description: text(5000),
  gmId: snowflake,
  gmName: name(100),
};
export const cast = z.strictObject({
  discordName: name(100),
  discordId: snowflake.nullable().optional(),
  realName: text(120).default(''),
  characterName: name(120),
  companions: z
    .array(
      z.strictObject({ type: z.enum(['Familiar', 'Animal Companion', 'Eidolon', 'Other']), name: name(120) }),
    )
    .max(30)
    .default([]),
});
export const content = z
  .strictObject({ title: text(160).optional(), teaser: text(4000).optional() })
  .refine((v) => Object.keys(v).length, 'Supply title or teaser');
export const scopes = ['schedule:read', 'workflow:read', 'processing:write', 'content:write', 'notes:write'];
export const processingProgress = z.strictObject({
  attempt: z.int32().positive(),
  sequence: z.int32().positive(),
  stage: z.enum(['intake', 'writing', 'review', 'publication', 'delivery', 'cleanup']),
  state: z.enum(['running', 'waiting', 'attention', 'interrupted']),
});
