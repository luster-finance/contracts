import type { Gacha } from './gacha';

export type InventoryDraw = Omit<Gacha, 'metadata'> & {
  metadata: Omit<Gacha['metadata'], 'name'> & { name: 'inventoryDraw' };
};
