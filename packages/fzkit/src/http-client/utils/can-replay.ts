import type { AxiosRequestConfig } from 'axios';

export const canReplay = ({ method, data }: AxiosRequestConfig) =>
  data == null && ['get', 'head', 'options'].includes(method?.toLowerCase() ?? '');
