import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';

export const resolveAdapter: (
  adapter: InternalAxiosRequestConfig['adapter'],
  config: InternalAxiosRequestConfig
) => AxiosAdapter = axios.getAdapter;
