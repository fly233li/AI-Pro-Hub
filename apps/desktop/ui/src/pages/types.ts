import type { ReactNode } from 'react';

export type Notify = (message: string, tone?: 'ok' | 'error') => void;

export interface PageProps {
  notify: Notify;
}
