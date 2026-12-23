#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
publish_github.py —— 用 GitHub REST API 一键发布本项目
  1. 创建（或复用）仓库
  2. 把当前目录全部文件提交到 main 分支（Git Data API，单次提交；不依赖 git push 连通性）
  3. 开启 GitHub Pages（Source: main 分支 /docs 目录）
  4. 把仓库 homepage 设为 Pages 地址

用法：
  Windows PowerShell:   $env:GITHUB_TOKEN="ghp_xxx";  python scripts/publish_github.py
  macOS / Linux:        GITHUB_TOKEN=ghp_xxx python scripts/publish_github.py
  可选参数：
    --repo NAME          仓库名（默认 pano-geotagger）
    --owner OWNER        归属用户/组织（默认当前 token 的登录用户）
    --description TEXT   仓库简介
    --private            私有仓库（注意：私有仓库的 Pages 需要付费计划，通常用公开仓库）
    --message TEXT       提交说明
    --dry-run            只打印将要上传的文件与步骤，不调用写接口
    --skip-pages         不开启 Pages

Token 权限：classic PAT 勾选 repo（创建仓库 + 写内容 + 管理 Pages）；或 fine-grained PAT，
对账户开通 "Administration: read & write"（创建仓库）与 "Pages: read & write"。
脚本只从环境变量或 --token 读取令牌，不写入任何文件。
"""
import argparse
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

API = "https://api.github.com"
SKIP_DIRS = {".git", ".venv", "__pycache__", "node_modules", "cache", ".idea", ".vscode"}
SKIP_FILES = {"applied.json", "points.json", "scan.log"}
SKIP_EXT = (".pyc", ".log", ".tmp")


def api(method, path, token=None, body=None, ok=(200, 201, 204)):
    url = path if path.startswith("http") else API + path
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
               "User-Agent": "pano-geotagger-publisher"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw.decode("utf-8")) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            msg = json.loads(raw).get("message", "") or raw[:200]
        except Exception:
            msg = raw[:200]
        if e.code in ok:
            return e.code, {"message": msg}
        raise RuntimeError("%s %s -> HTTP %s: %s" % (method, path, e.code, msg))


def collect_files(root):
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for fn in sorted(filenames):
            if fn in SKIP_FILES or fn.lower().endswith(SKIP_EXT):
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace("\\", "/")
            out.append((rel, full))
    out.sort()
    return out


def main():
    ap = argparse.ArgumentParser(description="发布 pano-geotagger 到 GitHub 并开启 Pages")
    ap.add_argument("--token", default=os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or "")
    ap.add_argument("--repo", default="pano-geotagger")
    ap.add_argument("--owner", default="")
    ap.add_argument("--description", default="给照片批量写入 GPS 坐标与 360° 全景信息（纯前端网页版 + 本地版）")
    ap.add_argument("--message", default="Initial commit: PanoGeoTagger web + desktop")
    ap.add_argument("--private", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--skip-pages", action="store_true")
    args = ap.parse_args()

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    files = collect_files(root)
    if not files:
        sys.exit("没有找到要上传的文件")
    total = sum(os.path.getsize(f) for _, f in files)
    print("项目目录: %s" % root)
    print("待上传文件: %d 个，共 %.1f KB" % (len(files), total / 1024.0))
    if args.dry_run:
        for rel, full in files:
            print("  %-58s %8d B" % (rel, os.path.getsize(full)))
        print("\n[dry-run] 未调用任何写接口。")
        return

    if not args.token:
        sys.exit("缺少 GitHub Token：请设置环境变量 GITHUB_TOKEN（或传 --token）。详见脚本头部说明。")
    token = args.token.strip()

    # 1) 身份
    _, me = api("GET", "/user", token)
    login = me.get("login")
    if not login:
        sys.exit("Token 无效：/user 未返回 login")
    owner = args.owner or login
    print("GitHub 账号: %s%s" % (login, "" if owner == login else "（发布到 %s）" % owner))

    # 2) 仓库：存在则复用，否则创建
    full_name = "%s/%s" % (owner, args.repo)
    code, repo = api("GET", "/repos/" + full_name, token, ok=(200, 404))
    if code == 404:
        payload = {"name": args.repo, "description": args.description, "private": bool(args.private),
                   "has_issues": True, "has_wiki": False, "auto_init": False}
        if owner != login and args.owner:
            st, repo = api("POST", "/orgs/%s/repos" % owner, token, payload)
        else:
            st, repo = api("POST", "/user/repos", token, payload)
        print("已创建仓库: %s" % repo.get("html_url"))
    else:
        print("复用已有仓库: %s" % repo.get("html_url"))

    # 3) 已有 main 分支？（用于增量提交）
    code_ref, ref = api("GET", "/repos/%s/git/ref/heads/main" % full_name, token, ok=(200, 404, 409))
    parent_sha = ref.get("object", {}).get("sha") if (code_ref == 200 and isinstance(ref, dict)) else None
    base_tree = None
    if parent_sha:
        _, commit = api("GET", "/repos/%s/git/commits/%s" % (full_name, parent_sha), token)
        if (commit.get("message") or "").strip() == "chore: bootstrap repository" and commit.get("parents") == []:
            # 只有脚本自己放的引导文件：忽略它，用完整的根提交替换
            parent_sha = None
            base_tree = None
            print("检测到引导提交，将用完整文件树创建根提交")
        else:
            base_tree = commit.get("tree", {}).get("sha")
            print("检测到已有 main 分支，将作为新提交的父提交（保留历史）")
    else:
        print("检测到空仓库：先用 Contents API 写入一个引导文件（空仓库不能直接创建 blob）")
        boot = base64.b64encode(b"# pano-geotagger\n").decode("ascii")
        api("PUT", "/repos/%s/contents/README.md" % full_name, token,
            {"message": "chore: bootstrap repository", "content": boot}, ok=(201, 409, 422))
        parent_sha = None
        base_tree = None
        print("引导完成，将用完整文件树创建一个根提交替换它")

    # 4) 上传 blobs
    blobs = []
    for i, (rel, full) in enumerate(files, 1):
        with open(full, "rb") as f:
            content = base64.b64encode(f.read()).decode("ascii")
        _, b = api("POST", "/repos/%s/git/blobs" % full_name, token,
                   {"content": content, "encoding": "base64"})
        blobs.append({"path": rel, "mode": "100644", "type": "blob", "sha": b["sha"]})
        sys.stdout.write("\r  上传内容 %d/%d  %-50s" % (i, len(files), rel[:50]))
        sys.stdout.flush()
    print()

    # 5) tree / commit / ref
    tree_payload = {"tree": blobs}
    if base_tree:
        tree_payload["base_tree"] = base_tree
    _, tree = api("POST", "/repos/%s/git/trees" % full_name, token, tree_payload)
    commit_payload = {"message": args.message, "tree": tree["sha"], "parents": [parent_sha] if parent_sha else []}
    _, new_commit = api("POST", "/repos/%s/git/commits" % full_name, token, commit_payload)
    if parent_sha:
        api("PATCH", "/repos/%s/git/refs/heads/main" % full_name, token, {"sha": new_commit["sha"], "force": True})
    else:
        st_ref, _ = api("POST", "/repos/%s/git/refs" % full_name, token, {"ref": "refs/heads/main", "sha": new_commit["sha"]}, ok=(201, 422))
        if st_ref == 422:
            api("PATCH", "/repos/%s/git/refs/heads/main" % full_name, token, {"sha": new_commit["sha"], "force": True})
    print("已推送 main 分支: commit %s" % new_commit["sha"][:10])

    # 默认分支兜底
    try:
        api("PATCH", "/repos/" + full_name, token, {"default_branch": "main", "description": args.description})
    except Exception as e:
        print("  (设置默认分支时提示: %s)" % e)

    pages_url = "https://%s.github.io/%s/" % (owner.lower(), args.repo) if owner.lower() != args.repo.lower() \
        else "https://%s.github.io/" % owner.lower()

    # 6) Pages（main /docs）
    if not args.skip_pages:
        if args.private:
            print("提示：私有仓库的 GitHub Pages 需要付费计划，已跳过开启 Pages。")
        else:
            src = {"source": {"branch": "main", "path": "/docs"}}
            st, res = api("POST", "/repos/%s/pages" % full_name, token, src, ok=(201, 409, 422))
            if st in (409, 422):
                # 已开启或参数不同：更新为 main /docs
                st2, res = api("PUT", "/repos/%s/pages" % full_name, token, src, ok=(200, 204, 409, 422))
                print("Pages 已存在，已更新为 main /docs（HTTP %s）" % st2)
            else:
                print("已开启 GitHub Pages：main 分支 /docs 目录")
            try:
                _, pg = api("GET", "/repos/%s/pages" % full_name, token, ok=(200, 404))
                if pg.get("html_url"):
                    pages_url = pg["html_url"].rstrip("/") + "/"
                if pg.get("status"):
                    print("  Pages 状态: %s（首次构建通常需要 30~90 秒）" % pg.get("status"))
            except Exception as e:
                print("  (读取 Pages 状态失败: %s)" % e)
            try:
                api("PATCH", "/repos/" + full_name, token, {"homepage": pages_url})
            except Exception:
                pass

    # 7) topics（失败不影响）
    try:
        api("PUT", "/repos/%s/topics" % full_name, token,
            {"names": ["exif", "gps", "panorama", "360-photo", "photosphere", "xmp", "geotagging", "webp"]})
    except Exception:
        pass

    print("\n完成！")
    print("  仓库    : %s" % repo.get("html_url", "https://github.com/" + full_name))
    print("  在线体验: %s" % pages_url)
    print("  提示    : GitHub Pages 首次发布需要等待约 1 分钟；之后更新代码重新运行本脚本即可。")


if __name__ == "__main__":
    main()
