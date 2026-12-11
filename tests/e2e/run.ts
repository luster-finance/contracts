import { checkOutcomes } from './outcomes';
import { indexerUrl } from './indexer';

indexerUrl();
await import('./marketplace');
await import('./inventory');
checkOutcomes();
