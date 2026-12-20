import { PublicError } from '../config.js';
export interface Adapter {
  search(): Promise<unknown[]>;
}
export const adapter: Adapter = {
  async search() {
    throw new PublicError('NotImplemented');
  },
};
