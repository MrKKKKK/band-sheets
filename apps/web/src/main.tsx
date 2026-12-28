import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Keep these font imports in sync with .storybook/preview.tsx.
import '@fontsource/noto-sans-jp/400.css';
import '@fontsource/noto-sans-jp/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';
import './index.css';
import { Root } from './Root.tsx';
import { I18nProvider } from './components/I18nProvider/I18nProvider';
import { createGisAuth } from './lib/auth/gis.ts';
import { getLocalStorage } from './lib/storage.ts';
import { tauriInvoke } from './lib/sync/desktopSync.ts';
import { PopoutScreen } from './screens/PopoutScreen.tsx';
import { VisualizerScreen } from './screens/VisualizerScreen.tsx';
import {
  VISUALIZER_HASH,
  desktopVisualizer,
} from './lib/visualizer/visualizer.ts';
import { POPOUT_HASH, desktopPopout } from './lib/popout/popout.ts';

const storage = getLocalStorage();
// The real Google sign-in (GIS token model). Without VITE_GOOGLE_CLIENT_ID
// (.env.local) the status is 'unconfigured' and the app works locally only.
// The desktop app never signs in to Drive (its origin is not registered; it
// syncs through a folder, #156), even when built with a client id.
const auth = createGisAuth({
  clientId: tauriInvoke()
    ? undefined
    : (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined),
  storage,
});

const invoke = tauriInvoke();
// The desktop app's second window (D5-3c): the performance panel only.
const popout = invoke && location.hash === POPOUT_HASH;
// Its third: the MIDI visualizer (#315).
const visualizer = invoke && location.hash === VISUALIZER_HASH;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* The language this device chose (設定 › 一般・言語, first-run setup). */}
    <I18nProvider storage={storage}>
      {popout ? (
        <PopoutScreen popout={desktopPopout(invoke)} storage={storage} />
      ) : visualizer ? (
        <VisualizerScreen
          commands={desktopVisualizer(invoke)}
          storage={storage}
        />
      ) : (
        /* No `client`: Root uses the fetch Drive client (real Drive API). */
        <Root auth={auth} storage={storage} />
      )}
    </I18nProvider>
  </StrictMode>,
);
