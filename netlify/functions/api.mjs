import { getStore } from '@netlify/blobs';
import { createHandler } from '../lib/core.mjs';

export default createHandler(() => getStore({ name: 'chris-ma-chris', consistency: 'strong' }));

export const config = { path: '/api/*' };
