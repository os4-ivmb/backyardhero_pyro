import { firmwareJob } from '@/util/firmwareJob';

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } };

export default function handler(req, res) {
  return firmwareJob(req, res, 'receiver');
}
