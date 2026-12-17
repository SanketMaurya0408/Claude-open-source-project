/**
 * Mr. Friday — Background Voice Worker Preload
 * 
 * Provides secure IPC channels between Electron Main process and the
 * dedicated Background Audio Worker window.
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const originArg = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith('--server-origin='));
const defaultPort = Number(process.env.UNKNOWN_AI_PORT) || 3000;
const serverOrigin = originArg ? originArg.split('=').slice(1).join('=') : `http://127.0.0.1:${defaultPort}`;
const tokenArg = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith('--internal-token='));
const internalToken = tokenArg ? tokenArg.split('=').slice(1).join('=') : '';

contextBridge.exposeInMainWorld('fridayVoiceBridge', {
  serverOrigin,
  internalToken,
  sendStateChange: (stateEvent) => {
    ipcRenderer.send('voice:state-changed', stateEvent);
  },
  sendMicsUpdated: (mics) => {
    ipcRenderer.send('voice:mics-updated', mics);
  },
  sendWakeStatus: (status) => {
    ipcRenderer.send('voice:wake-status', status);
  },
  onCommand: (channel, callback) => {
    const validChannels = [
      'voice:start-listening',
      'voice:stop-listening',
      'voice:pause',
      'voice:resume',
      'voice:select-mic',
      'voice:set-wake-phrase',
      'voice:set-always-listen',
      'voice:set-enabled',
      'voice:set-sensitivity'
    ];
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, (_event, ...args) => callback(...args));
    }
  }
});
