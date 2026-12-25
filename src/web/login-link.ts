// 生成手机网页的登录链接：飞书「网页」命令用公网的，bridge web-link 用本机的。
import { parsePublicUrl } from '../config.js';
import type { LoginLink } from '../hooks/endpoint.js';
import type { WebAuth } from './auth.js';

export interface LoginLinksOpts {
  auth: WebAuth; publicUrl: string; webPort: number;
  down: () => string | null; // 网页服务没在监听的原因；正常运行时为 null
}

export function loginLinks(o: LoginLinksOpts): { publicLink(): LoginLink; localLink(): LoginLink } {
  const pub = parsePublicUrl(o.publicUrl);
  const base = pub && 'base' in pub ? pub.base : null;
  const make = (origin: string | null, localOnly: boolean): LoginLink => {
    if (!origin) return null;
    const why = o.down();
    if (why) return { error: `手机网页服务没有运行（${why}），现在发不了登录链接` };
    return `${origin}/#/login?t=${o.auth.issueLoginToken({ localOnly })}`;
  };
  return {
    publicLink: () => make(base, false),
    localLink: () => make(`http://127.0.0.1:${o.webPort}`, true),
  };
}
