/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_USE_MOCKS?: string;
  readonly VITE_WORKER_SERVER_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
