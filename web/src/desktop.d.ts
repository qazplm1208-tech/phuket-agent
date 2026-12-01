interface DesktopUpdate {
  status: 'idle' | 'checking' | 'not-available' | 'available' | 'downloading' | 'downloaded' | 'error';
  mode: 'dev' | 'dmg' | 'nsis' | 'portable';
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  releaseNotes?: string;
  checkedAt?: string;
  error?: string;
  silent?: boolean;
  progress?: { percent: number };
}
interface Window {
  phuketDesktop?: {
    isElectron: true; platform: string;
    getVersion(): Promise<string>; openExternal(url: string): Promise<void>; quit(): Promise<void>;
    minimize(): Promise<void>; toggleMaximize(): Promise<void>; close(): Promise<void>; isMaximized(): Promise<boolean>;
    setTheme(theme: 'light' | 'dark'): Promise<void>; onMaximizeChange(cb: (max: boolean) => void): () => void;
    onTrayChange(cb: (topic: string) => void): () => void;
    updater: {
      getState(): Promise<DesktopUpdate>; check(): Promise<DesktopUpdate>; download(): Promise<DesktopUpdate>; install(): Promise<DesktopUpdate>;
      syncPreferences(prefs: Pick<import('../../shared/types').AppSettings, 'autoCheckUpdates' | 'autoSilentUpdate'>): Promise<void>;
      onStateChange(cb: (state: DesktopUpdate) => void): () => void;
    };
  };
}
