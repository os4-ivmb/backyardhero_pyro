import { firmwareJob } from '@/util/firmwareJob';

export default function handler(req, res) {
  return firmwareJob(req, res);
}
