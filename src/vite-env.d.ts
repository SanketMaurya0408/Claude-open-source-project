/// <reference types="vite/client" />

/** package.json version, injected by vite.config.ts. */
declare const __APP_VERSION__: string;

interface Window {
  unknownAi?: {
    isDesktop?: boolean;
    pickCharacterSource?: () => Promise<string | null>;
    pickFile?: (kind: "whisper-cli" | "whisper-model") => Promise<string | null>;
    syncVoiceSettings?: (settings: {
      wakeWordEnabled?: boolean;
      alwaysListen?: boolean;
      wakePhrase?: string;
      micDeviceId?: string;
      sensitivity?: number;
    }) => void;
    [key: string]: unknown;
  };
}

declare module "mmd-parser" {
  export class Parser {
    parse(buffer: ArrayBuffer): any;
    parsePmx(buffer: ArrayBuffer): any;
    parsePmd(buffer: ArrayBuffer): any;
    parseVmd(buffer: ArrayBuffer): any;
  }
}

