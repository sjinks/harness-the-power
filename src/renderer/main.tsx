import '@fontsource-variable/dm-sans';
import '@fontsource/rajdhani/latin-500.css';
import '@fontsource/rajdhani/latin-600.css';
import '@fontsource/rajdhani/latin-700.css';
import '@fontsource/exo-2/latin-400.css';
import '@fontsource/exo-2/latin-500.css';
import '@fontsource/exo-2/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import 'cybercore-css/dist/cybercore.min.css';
import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { App } from './components/App';
import './app.css';

const container = document.getElementById('root');

if (!container) {
    throw new Error('Missing #root element');
}

createRoot(container).render(
    <StrictMode>
        <App />
    </StrictMode>,
);
