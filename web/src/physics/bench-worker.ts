// The workbench off the display thread, so a busy simulation never costs a frame.
import { host, type Order } from './bench';

const take = host((news) => (self as unknown as Worker).postMessage(news));
self.onmessage = ({ data }: MessageEvent<Order>) => take(data);
