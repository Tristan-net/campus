#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ZMU 课表 · 课表抓取与解析
--------------------------
从教务系统（乘方教务 / jwxt.zmu.edu.cn）读取当前学期的学生个人课表。

fetch_timetable() 返回结构：
{
  "term": "2026-2027 学年 第 1 学期",
  "startDate": "2026-08-31",          # 第 1 周周一
  "currentWeek": 17,
  "totalWeeks": 17,
  "periods": 12,
  "periodTimes": [["08:30","09:10"], ...],  # 每节 [开始, 结束]
  "courses": [
     {"name","teacher","room","roomNote","kind","day"(1-7),
      "start","end","weeks":[..],"timeText":"14:00–15:30"}
  ]
}
"""
import datetime
import json
import re
import urllib.parse


class SessionExpired(Exception):
    """登录状态已失效，需要重新登录。"""


# ---------------------------------------------------------------- 工具

def _forward_post(path, form):
    """经本地服务（带已登录 cookie）向教务系统 POST 表单，返回 (status, text, final_url)。"""
    import server
    data = urllib.parse.urlencode(form).encode("utf-8")
    hdrs = {
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    }
    status, _rh, body, final_url = server.forward(path, "POST", data, hdrs)
    return status, body.decode("utf-8", "ignore"), final_url


def _forward_get(path):
    import server
    status, _rh, body, final_url = server.forward(path, "GET", None, None)
    return status, body.decode("utf-8", "ignore"), final_url


def _post_json(path, form, what):
    status, text, final_url = _forward_post(path, form)
    low = text.lstrip()[:200].lower()
    if "new/login" in (final_url or "").lower() or low.startswith("<!doctype") or low.startswith("<html"):
        raise SessionExpired("SESSION_EXPIRED: 登录已过期，请重新登录")
    try:
        j = json.loads(text)
    except Exception:
        raise RuntimeError("%s 返回异常（HTTP %s）：%s" % (what, status, text[:120].replace("\n", " ")))
    if isinstance(j, dict):
        code = j.get("code")
        msg = str(j.get("message") or j.get("msg") or "")
        if code not in (0, 200) or j.get("success") is False:
            if any(k in msg for k in ("登录", "未登录", "过期", "失效")):
                raise SessionExpired("SESSION_EXPIRED: " + (msg or "登录已过期，请重新登录"))
            raise RuntimeError("%s 失败：%s" % (what, msg or ("code=%s" % code)))
    return j


def _guess_term_code():
    """根据当前日期估算学期代码：202601 表示 2026-2027 学年 第1学期。"""
    d = datetime.date.today()
    y = d.year
    if d.month >= 8:
        return "%d01" % y
    if d.month <= 1:
        return "%d01" % (y - 1)
    return "%d02" % (y - 1)


def _term_label(code):
    s = str(code)
    try:
        y = int(s[:4])
        half = s[4:6]
        no = "1" if half in ("01", "1") else "2"
        return "%d-%d 学年 第 %s 学期" % (y, y + 1, no)
    except Exception:
        return str(code)


def _split_list(s):
    return [x.strip() for x in str(s or "").split(",") if x.strip()]


def _compress_weeks(weeks):
    if not weeks:
        return ""
    a = sorted(set(int(w) for w in weeks))
    parts = []
    st = pv = a[0]
    for w in a[1:]:
        if w == pv + 1:
            pv = w
            continue
        parts.append(str(st) if st == pv else "%d-%d" % (st, pv))
        st = pv = w
    parts.append(str(st) if st == pv else "%d-%d" % (st, pv))
    return "、".join(parts) + "周"


def _dedupe_names(s):
    out = []
    seen = set()
    for n in _split_list(s):
        if n not in seen:
            seen.add(n)
            out.append(n)
    return "、".join(out)


def _parse_rooms(r):
    """返回 (主要教室, 多教室安排说明)。jxcdmc2 形如 '教室A-8,教室A-10,教室B-9'（后缀是周次）。"""
    jxcdmc = r.get("jxcdmc") or ""
    jx2 = r.get("jxcdmc2") or ""
    order = []
    room_weeks = {}
    for item in _split_list(jx2):
        m = re.match(r"^(.*)-(\d+)$", item)
        if m:
            room = m.group(1).strip()
            wk = int(m.group(2))
        else:
            room, wk = item.strip(), None
        if room not in room_weeks:
            room_weeks[room] = set()
            order.append(room)
        if wk is not None:
            room_weeks[room].add(wk)

    if not order:
        order = _split_list(jxcdmc)
        for room in order:
            room_weeks.setdefault(room, set())

    if not order:
        return "", ""

    if len(order) == 1:
        return order[0], ""

    # 多教室：取周次最多的那个作为默认教室，其余写成说明
    primary = sorted(order, key=lambda room: len(room_weeks.get(room, ())), reverse=True)[0]
    parts = []
    for room in order:
        wks = room_weeks.get(room) or set()
        label = room if room else "教室未定"
        if wks:
            parts.append("%s：%s" % (label, _compress_weeks(wks)))
        else:
            parts.append(label)
    return primary, "；".join(parts)


# ---------------------------------------------------------------- 主入口

def _resolve_term():
    """从课表入口页读出当前学期代码，读不到就按日期估算。"""
    try:
        _st, main_html, _ = _forward_get("/new/student/xsgrkb/main.page")
        m = re.search(r"xsgrkb/week\.page\?xnxqdm=(\d{4,6})", main_html or "")
        if m:
            return m.group(1)
    except SessionExpired:
        raise
    except Exception:
        pass
    return _guess_term_code()


def fetch_timetable():
    """抓取并解析当前学期个人课表。"""
    # 1) 当前学期代码
    term = _resolve_term()

    # 2) 周课表页：拿官方作息时间（businessHours）
    st, week_html, final_url = _forward_get("/new/student/xsgrkb/week.page?xnxqdm=" + term)
    if "businessHours" not in week_html and "xnxqdm" not in week_html:
        raise SessionExpired("SESSION_EXPIRED: 登录已过期，请重新登录")

    period_times = []
    m = re.search(r"businessHours\s*=\s*\$\.parseJSON\('(\[.*?\])'\)", week_html, re.S)
    if m:
        try:
            bh = json.loads(m.group(1))
            bh = sorted(bh, key=lambda x: str(x.get("jcdm", "")))
            for it in bh:
                period_times.append([str(it.get("qssj", ""))[:5], str(it.get("jssj", ""))[:5]])
        except Exception:
            period_times = []
    if not period_times:
        period_times = [
            ["08:30", "09:10"], ["09:20", "10:00"], ["10:10", "11:00"], ["11:00", "11:50"],
            ["14:00", "15:10"], ["14:50", "16:00"], ["15:50", "16:50"], ["16:40", "17:40"],
            ["19:00", "19:40"], ["19:50", "20:30"], ["20:50", "21:30"], ["21:40", "22:20"],
        ]
    periods = len(period_times)

    # 教务课表页固定的周次总数（页面里 for (var i = 0; i < 22; i++) 生成周次下拉）
    sel_weeks = 0
    m = re.search(r"for\s*\(\s*var\s+i\s*=\s*0;\s*i\s*<\s*(\d+);\s*i\+\+\s*\)", week_html)
    if m:
        try:
            sel_weeks = int(m.group(1))
        except Exception:
            sel_weeks = 0

    # 3) 第 1 周的日期 → 开学第一周周一
    start_date = ""
    try:
        dates = _post_json("/new/xlxx/getDatesOfWeek", {"xnxqdm": term, "zc": "1"}, "校历周日期")
        if isinstance(dates, list) and dates:
            rows = sorted(dates, key=lambda x: str(x.get("rq", "")))
            start_date = str(rows[0].get("rq", ""))[:10]
    except SessionExpired:
        raise
    except Exception:
        start_date = ""

    # 4) 拉整学期课表数据（zc 为空 = 全部周次）
    if start_date:
        d0 = datetime.date.fromisoformat(start_date)
    else:
        d0 = datetime.date.today() - datetime.timedelta(days=60)
    d1 = (d0 - datetime.timedelta(days=14)).strftime("%Y-%m-%d") + " 00:00:00"
    d2 = (d0 + datetime.timedelta(days=7 * 30)).strftime("%Y-%m-%d") + " 23:59:59"
    j = _post_json(
        "/new/student/xsgrkb/getCalendarWeekDatas",
        {"d1": d1, "d2": d2, "zc": "", "szxqdm": "", "xnxqdm": term, "yxdm": ""},
        "课表数据",
    )
    rows = j.get("data") if isinstance(j, dict) else None
    if not isinstance(rows, list):
        raise RuntimeError("课表数据格式异常")

    # 5) 解析为前端使用的结构
    courses = []
    max_week = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        name = str(r.get("kcmc") or "").strip()
        if not name:
            continue

        # 星期：xq 为 周一=1 .. 周日=7；没有时用 qsxq（周日=1..周六=7）换算
        day = 0
        try:
            day = int(str(r.get("xq") or "").strip())
        except Exception:
            day = 0
        if not (1 <= day <= 7):
            qs = str(r.get("qsxq") or "").strip()
            day = {"1": 7, "2": 1, "3": 2, "4": 3, "5": 4, "6": 5, "7": 6}.get(qs, 0)
        if not (1 <= day <= 7):
            continue

        # 节次
        def _int(v, default=0):
            try:
                return int(str(v).strip())
            except Exception:
                return default
        start = _int(r.get("ps")) or 1
        end = _int(r.get("pe")) or start
        if end < start:
            start, end = end, start
        start = max(1, min(periods, start))
        end = max(start, min(periods, end))

        # 周次
        weeks = []
        for tok in str(r.get("zc") or "").split(","):
            tok = tok.strip()
            if tok.isdigit():
                w = int(tok)
                if w > 0:
                    weeks.append(w)
        weeks = sorted(set(weeks))
        if not weeks:
            continue
        if weeks[-1] > max_week:
            max_week = weeks[-1]

        # 上课时间（以教务当条排课时间为准）
        qs = str(r.get("qssj") or "")[:5]
        js = str(r.get("jssj") or "")[:5]
        if not (qs and js):
            a = period_times[start - 1] if start - 1 < periods else ["", ""]
            b = period_times[end - 1] if end - 1 < periods else ["", ""]
            qs, js = a[0], b[1]
        time_text = (qs + "–" + js) if (qs and js) else ""

        room, room_note = _parse_rooms(r)
        courses.append({
            "name": name,
            "teacher": _dedupe_names(r.get("teaxms") or ""),
            "room": room,
            "roomNote": room_note,
            "kind": str(r.get("jxhjmc") or "").strip(),
            "day": day,
            "start": start,
            "end": end,
            "weeks": weeks,
            "timeText": time_text,
            "raw": "",
        })

    # 6) 当前周 / 总周数
    today = datetime.date.today()
    cur_week = 1
    if start_date:
        try:
            diff = (today - datetime.date.fromisoformat(start_date)).days
            cur_week = diff // 7 + 1
        except Exception:
            cur_week = 1
    total_weeks = max(max_week, cur_week, sel_weeks, 1)
    cur_week = max(1, min(total_weeks, cur_week))

    courses.sort(key=lambda c: (c["day"], c["start"], c["name"]))
    return {
        "term": _term_label(term),
        "termCode": term,
        "startDate": start_date,
        "currentWeek": cur_week,
        "totalWeeks": total_weeks,
        "periods": periods,
        "periodTimes": period_times,
        "courses": courses,
    }


# ---------------------------------------------------------------- 考试安排

def fetch_exams():
    """抓取当前学期考试安排。

    返回：{"term": "...", "exams": [{name,date,weekday,start,end,timeText,week,
          room,campus,seat,type,category,mode,note}]}
    """
    term = _resolve_term()
    status, text, final_url = _forward_post(
        "/new/student/xsksrw/paginateXsksrw",
        {"xnxqdm": term, "page": 1, "rows": 100, "sort": "zc,xq,jcdm2", "order": "asc"},
    )
    low = text.lstrip()[:200].lower()
    if "new/login" in (final_url or "").lower() or low.startswith("<!doctype") or low.startswith("<html"):
        raise SessionExpired("SESSION_EXPIRED: 登录已过期，请重新登录")
    try:
        j = json.loads(text)
    except Exception:
        raise RuntimeError("考试安排返回异常（HTTP %s）：%s" % (status, text[:120].replace("\n", " ")))
    if not isinstance(j, dict):
        raise RuntimeError("考试安排格式异常")
    rows = j.get("rows")
    if rows is None and isinstance(j.get("data"), list):
        rows = j.get("data")
    if rows is None:
        msg = str(j.get("message") or j.get("msg") or "")
        if any(k in msg for k in ("登录", "未登录", "过期")):
            raise SessionExpired("SESSION_EXPIRED: " + msg)
        raise RuntimeError("考试安排失败：" + (msg or "返回格式异常"))

    exams = []
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        name = str(r.get("kcmc") or "").strip()
        if not name:
            continue
        date = str(r.get("ksrq") or "").strip()[:10]
        m = re.match(r"^(\d{4})\D+(\d{1,2})\D+(\d{1,2})", date)
        if m:
            date = "%04d-%02d-%02d" % (int(m.group(1)), int(m.group(2)), int(m.group(3)))

        parts = [p.strip() for p in re.split(r"-{2,}", str(r.get("kssj") or "")) if p.strip()]
        st = parts[0][:5] if parts else ""
        et = parts[1][:5] if len(parts) > 1 else ""

        weekday = 0
        try:
            weekday = int(str(r.get("xq") or "").strip())
        except Exception:
            weekday = 0
        if not (1 <= weekday <= 7) and m:
            try:
                weekday = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoweekday()
            except Exception:
                weekday = 0

        week = 0
        try:
            week = int(str(r.get("zc") or "").strip())
        except Exception:
            week = 0

        seat = str(r.get("zwh") or "").strip()
        if seat.endswith(".0"):
            seat = seat[:-2]
        mode = "开卷" if str(r.get("ksxs") or "").strip() == "1" else "闭卷"

        hours_raw = r.get("xs")
        try:
            hours = str(int(float(hours_raw)))
        except Exception:
            hours = str(hours_raw or "").strip()
        sfhk = str(r.get("sfhk") or "").strip().lower()
        defer = "是" if sfhk in ("1", "true", "y", "yes") else "否"

        exams.append({
            "name": name,
            "date": date,
            "weekday": weekday,
            "start": st,
            "end": et,
            "timeText": (st + "–" + et) if (st and et) else (st or ""),
            "week": week,
            "room": str(r.get("kscdmc") or "").strip(),
            "campus": str(r.get("xqmc") or "").strip(),
            "seat": seat,
            "type": str(r.get("ksaplxmc") or "").strip(),
            "category": str(r.get("kslbmc") or "").strip(),
            "mode": mode,
            "note": str(r.get("bz") or "").strip(),
            # 以下为教务系统考试安排表的完整字段
            "studentId": str(r.get("xsbh") or "").strip(),
            "studentName": str(r.get("xsxm") or "").strip(),
            "hours": hours,
            "paperNo": str(r.get("sjbh") or "").strip(),
            "courseNo": str(r.get("kcbh") or "").strip(),
            "assess": str(r.get("khxsmc") or "").strip(),
            "periods": str(r.get("jcdm2") or "").strip(),
            "defer": defer,
            "termCode": str(r.get("xnxqdm") or "").strip(),
            "recordId": str(r.get("ksrcdm") or "").strip(),
        })

    exams.sort(key=lambda e: (e["date"], e["start"], e["name"]))
    return {"term": _term_label(term), "exams": exams}