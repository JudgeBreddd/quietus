import type { ShownSettings } from './types.js';

export type AlertChannelId = 'discord' | 'generic' | 'ntfy' | 'gotify' | 'apprise';

export interface AlertChannel {
  id: AlertChannelId;
  /** In a sentence: "did not reach ...". */
  said: string;
  /** The setting that holds the address; the channel is on when it is not empty. */
  url: 'discordWebhookUrl' | 'genericWebhookUrl' | 'ntfyUrl' | 'gotifyUrl' | 'appriseUrl';
  token?: 'ntfyToken' | 'gotifyToken';
  status: 'discordWebhookStatus' | 'genericWebhookStatus' | 'ntfyStatus' | 'gotifyStatus' | 'appriseStatus';
}

/** U08: every alert channel. The sender, the Test buttons, the overview banner and the settings page all read this list. */
export const ALERT_CHANNELS: AlertChannel[] = [
  { id: 'discord', said: 'Discord', url: 'discordWebhookUrl', status: 'discordWebhookStatus' },
  { id: 'ntfy', said: 'ntfy', url: 'ntfyUrl', token: 'ntfyToken', status: 'ntfyStatus' },
  { id: 'gotify', said: 'Gotify', url: 'gotifyUrl', token: 'gotifyToken', status: 'gotifyStatus' },
  { id: 'apprise', said: 'Apprise', url: 'appriseUrl', status: 'appriseStatus' },
  { id: 'generic', said: 'the generic webhook', url: 'genericWebhookUrl', status: 'genericWebhookStatus' },
];

/** Is this setting filled in, shown or not? */
export const isSet = (settings: ShownSettings, key: AlertChannel['url'] | 'heartbeatUrl'): boolean => Boolean(settings[key].trim()) || Boolean(settings.hiddenSettings?.includes(key));

/** Channels with an address in the settings. */
export const configuredChannels = (settings: ShownSettings): AlertChannel[] => ALERT_CHANNELS.filter((ch) => isSet(settings, ch.url));
