import * as https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';

export interface ProxyResponse {
  statusCode: number;
  body: string;
}

export function postAnthropicThroughProxy(options: {
  proxyUrl: string;
  ca: string;
  body: unknown;
  headers?: Record<string, string>;
}): Promise<ProxyResponse> {
  const payload = JSON.stringify(options.body);
  const agent = new HttpsProxyAgent(options.proxyUrl);

  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: 'api.anthropic.com',
      port: 443,
      path: '/v1/messages',
      method: 'POST',
      agent,
      ca: options.ca,
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        connection: 'close',
        ...options.headers,
      },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.once('end', () => {
        agent.destroy();
        resolve({
          statusCode: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
        });
      });
    });
    request.once('error', error => {
      agent.destroy();
      reject(error);
    });
    request.end(payload);
  });
}
