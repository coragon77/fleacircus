import { contextBridge, ipcRenderer, webFrame } from 'electron';
import type { FleacircusApi, HubPushMessage, PtyPushMessage } from '../shared/ipc.js';

// Lock Chromium visual zoom so exact 3x/2x integer pixel scaling is never blurred.
webFrame.setVisualZoomLevelLimits(1, 1);

const api: FleacircusApi = {
  getSnapshot: () => ipcRenderer.invoke('hub:snapshot'),
  restartHub: () => ipcRenderer.invoke('hub:restart'),
  onHubEvent: (cb) => {
    const listener = (_ev: Electron.IpcRendererEvent, msg: HubPushMessage) => cb(msg);
    ipcRenderer.on('hub:event', listener);
    return () => ipcRenderer.removeListener('hub:event', listener);
  },
  spawnAgent: (params) => ipcRenderer.invoke('agent:spawn', params),
  setAgentSkin: (id, skin, onlyIfUnset) =>
    ipcRenderer.invoke('agent:setSkin', id, skin, onlyIfUnset),
  setAgentSeat: (id, seat) => ipcRenderer.invoke('agent:setSeat', id, seat),
  dismissWaiting: (id) => ipcRenderer.invoke('agent:dismissWaiting', id),
  detachAgent: (id) => ipcRenderer.invoke('agent:detach', id),
  reattachAgent: (id) => ipcRenderer.invoke('agent:reattach', id),
  killAgent: (id) => ipcRenderer.invoke('agent:kill', id),
  listSessions: (params) => ipcRenderer.invoke('session:list', params),
  resumeSession: (params) => ipcRenderer.invoke('session:resume', params),
  forgetSession: (params) => ipcRenderer.invoke('session:forget', params),
  unforgetSession: (params) => ipcRenderer.invoke('session:unforget', params),
  listMail: (params) => ipcRenderer.invoke('mail:list', params),
  getSwarmWorkerDetail: (workerId) => ipcRenderer.invoke('swarm:detail', workerId),
  ptyAttach: (ptyId) => ipcRenderer.invoke('pty:attach', ptyId),
  ptyDetachView: (ptyId) => {
    ipcRenderer.send('pty:detachView', ptyId);
  },
  ptyWrite: (ptyId, data) => {
    ipcRenderer.send('pty:write', ptyId, data);
  },
  ptyResize: (ptyId, cols, rows) => ipcRenderer.invoke('pty:resize', ptyId, cols, rows),
  onPtyEvent: (cb) => {
    const listener = (_ev: Electron.IpcRendererEvent, msg: PtyPushMessage) => cb(msg);
    ipcRenderer.on('pty:event', listener);
    return () => ipcRenderer.removeListener('pty:event', listener);
  },
  pickDirectory: (defaultPath) => ipcRenderer.invoke('os:pickDirectory', defaultPath),
  readClipboard: () => ipcRenderer.invoke('os:readClipboard'),
  writeClipboard: (text) => ipcRenderer.invoke('os:writeClipboard', text),
};

contextBridge.exposeInMainWorld('fleacircus', api);
