import { z } from "zod";

export const ChannelPlatformSchema = z.enum(["telegram", "dingtalk", "qq"]);
export type ChannelPlatform = z.infer<typeof ChannelPlatformSchema>;

export const ChannelBindingStatusSchema = z.enum(["ACTIVE", "REVOKED"]);
export type ChannelBindingStatus = z.infer<typeof ChannelBindingStatusSchema>;

export const ChannelBindingRecordSchema = z.object({
  bindingId: z.string().min(1),
  platform: ChannelPlatformSchema,
  externalUserId: z.string().min(1),
  externalChatId: z.string().min(1),
  conversationId: z.string().min(1),
  workspace: z.string().min(1),
  label: z.string().nullable(),
  status: ChannelBindingStatusSchema,
  boundAt: z.iso.datetime({ offset: true }),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ChannelBindingRecord = z.infer<typeof ChannelBindingRecordSchema>;

export const TelegramChannelConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    botTokenEnv: z.string().min(1).default("ZIMO_TELEGRAM_BOT_TOKEN"),
    apiBaseUrl: z.url().optional(),
    pollTimeoutSec: z.number().int().min(1).max(60).default(25),
    allowGroupChats: z.boolean().default(false),
  })
  .strict();
export type TelegramChannelConfig = z.infer<typeof TelegramChannelConfigSchema>;

export const DingTalkChannelConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    clientIdEnv: z.string().min(1).default("ZIMO_DINGTALK_CLIENT_ID"),
    clientSecretEnv: z.string().min(1).default("ZIMO_DINGTALK_CLIENT_SECRET"),
    openApiBaseUrl: z.url().optional(),
    allowGroupChats: z.boolean().default(false),
  })
  .strict();
export type DingTalkChannelConfig = z.infer<typeof DingTalkChannelConfigSchema>;

export const QqChannelConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    appIdEnv: z.string().min(1).default("ZIMO_QQ_APP_ID"),
    clientSecretEnv: z.string().min(1).default("ZIMO_QQ_CLIENT_SECRET"),
    apiBaseUrl: z.url().optional(),
    tokenUrl: z.url().optional(),
    sandbox: z.boolean().default(false),
    allowGroupChats: z.boolean().default(false),
  })
  .strict();
export type QqChannelConfig = z.infer<typeof QqChannelConfigSchema>;

export const ChannelsConfigSchema = z
  .object({
    telegram: TelegramChannelConfigSchema.optional(),
    dingtalk: DingTalkChannelConfigSchema.optional(),
    qq: QqChannelConfigSchema.optional(),
  })
  .strict();
export type ChannelsConfig = z.infer<typeof ChannelsConfigSchema>;
