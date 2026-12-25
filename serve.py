#!/usr/bin/env python3
# ============================================================================
# serve.py ― 開発用の静的サーバー（no-cache）
# ----------------------------------------------------------------------------
# ブラウザがJS/JSON/HTMLをキャッシュして「編集が反映されない」問題を防ぐため、
# すべてのレスポンスに Cache-Control: no-store を付けて配信する。
#
#   python3 serve.py            # ポート8011で起動（このMacからだけ開ける）
#   python3 serve.py 8000       # ポート指定
#   python3 serve.py 8011 --lan # 同じWi-FiのiPhone/iPadからも開けるようにする
#
# 以前は常に同じWi-Fiの全員から開ける状態で、APIキー入りの config.local.js も読めてしまっていた。
# 既定をこのMac限定にし、--lan のときも config.local.js や .git などは他の端末に渡さない。
# ============================================================================
import os
import sys
import http.server
import posixpath
import urllib.parse

# このスクリプトのあるディレクトリ（= live-cam-japan）を配信ルートにする
os.chdir(os.path.dirname(os.path.abspath(__file__)))

LAN = "--lan" in sys.argv
args = [a for a in sys.argv[1:] if a != "--lan"]
PORT = int(args[0]) if args else 8011


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def send_head(self):
        path = posixpath.normpath(urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)).lower()
        secret = path.endswith("/config.local.js") or "/." in path
        if secret and self.client_address[0] != "127.0.0.1":
            self.send_error(403)
            return None
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


# 同時に複数の要求をさばく（1件ずつだと、ブラウザが先に張った接続で後続が待たされることがある）
with http.server.ThreadingHTTPServer(("" if LAN else "127.0.0.1", PORT), NoCacheHandler) as httpd:
    print(f"Serving live-cam-japan on http://localhost:{PORT}  (no-cache{'・LAN公開' if LAN else ''})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
