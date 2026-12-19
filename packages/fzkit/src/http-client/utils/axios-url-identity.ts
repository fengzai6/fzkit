import axios, { type AxiosRequestConfig } from 'axios';

export function hasUrlIdentity({ baseURL, url, allowAbsoluteUrls }: AxiosRequestConfig) {
  if (!baseURL?.includes('@') && !url?.includes('@')) return false;
  try {
    const address = axios.getUri({ baseURL: baseURL ?? '', url, allowAbsoluteUrls, params: null });
    const target = new URL(address, 'http://localhost');
    return Boolean(target.username || target.password);
  } catch {
    return true;
  }
}
