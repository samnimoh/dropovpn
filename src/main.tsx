import React from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

// Errors in the window go to the same log and Activity list as the main process.
const report = (error: unknown) => void window.dropovpn?.reportError(error instanceof Error ? error.stack || error.message : String(error)).catch(() => {});
window.addEventListener('error', event => report(event.error || event.message));
window.addEventListener('unhandledrejection', event => report(event.reason));

// A rendering error would otherwise leave a blank window with no way forward.
class Boundary extends React.Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { report(error); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="fatal" role="alert"><h1>Something went wrong in this window.</h1><p>Your VPN and device mesh keep running.</p><button className="button primary" onClick={() => location.reload()}>Reload</button></div>;
  }
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><Boundary><App /></Boundary></React.StrictMode>);
