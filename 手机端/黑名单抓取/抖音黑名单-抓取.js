/**
 * 抖音黑名单管家 · 手机端 v2（已在红米 K50U / 抖音 38.4.0 实测校准）
 * 运行环境：AutoJs6 / AutoX.js（Auto.js 4.x 系 API）
 *
 * 能做什么：
 *   1) 全量抓取账号「黑名单」（含你在手机上手动拉黑的人）
 *   2) 导出 /sdcard/抖音黑名单.txt 与 .json
 *   3) 可选：POST 到电脑端拉黑管家面板（PANEL 填地址）
 *   4) 按昵称搜索并拉黑一个人
 *
 * 用法：装 AutoJs6 → 开无障碍 → 导入本文件 → 运行
 */

var PKG = "com.ss.android.ugc.aweme";      // 手机里若有两个抖音，用登录了这个账号的那个
var OUT_TXT = "/sdcard/抖音黑名单.txt";
var OUT_JSON = "/sdcard/抖音黑名单.json";
var PANEL = "";                            // 例如 "http://192.168.8.181:8765"，留空不上传

function toastLog(s) { toast(s); console.log(s); }
function goBack() { try { back(); } catch (e) {} sleep(800); }

function tapText(t, timeout) {
    var w = text(t).findOne(timeout || 4000);
    if (w) {
        try { w.click(); return true; } catch (e) {}
        try { click(w.bounds().centerX(), w.bounds().centerY()); return true; } catch (e) {}
    }
    return false;
}

function hasText(t, timeout) { return text(t).findOne(timeout || 1500) != null; }

/* ---------------- 1. 走到黑名单页 ---------------- */

function openBlacklist() {
    console.log("启动抖音…");
    app.launch(PKG);
    sleep(7000);

    // 关掉可能出现的弹窗
    ["以后再说", "暂不", "关闭", "我知道了", "跳过"].forEach(function (t) {
        var w = text(t).findOne(1200);
        if (w) { try { w.click(); } catch (e) {} sleep(600); }
    });

    // 底部「我」
    if (!tapText("我", 6000)) { toastLog("没找到「我」，确认抖音已登录"); return false; }
    sleep(2500);

    // 我的页右上角 ≡（没有文字，只能按坐标：宽度 91.6%、高度 4.4%）
    click(Math.round(device.width * 0.916), Math.round(device.height * 0.044));
    sleep(1800);

    if (!tapText("设置", 5000)) { toastLog("侧栏没出来，没找到「设置」"); return false; }
    sleep(1800);
    if (!tapText("隐私设置", 5000)) { toastLog("没找到「隐私设置」"); return false; }
    sleep(1800);
    if (!tapText("黑名单", 5000)) { toastLog("没找到「黑名单」"); return false; }
    sleep(2500);

    console.log("已进入黑名单页");
    return true;
}

/* ---------------- 2. 以「解除拉黑」按钮为锚点切条目 ---------------- */

function textsOnScreen() {
    var out = [];
    var nodes = className("android.widget.TextView").find();
    for (var i = 0; i < nodes.length; i++) {
        var t = (nodes[i].text() || "").trim();
        if (!t) continue;
        var b = nodes[i].bounds();
        out.push({ text: t, top: b.top, bottom: b.bottom, left: b.left, right: b.right });
    }
    return out;
}

function parseScreen() {
    var all = textsOnScreen();
    var btns = all.filter(function (n) { return n.text === "解除拉黑"; });
    var rows = [];
    for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        var cy = (b.top + b.bottom) / 2;
        var cand = all.filter(function (n) {
            if (n.text === "解除拉黑") return false;
            if (n.right > b.left + 20) return false;              // 必须在按钮左侧
            var my = (n.top + n.bottom) / 2;
            return Math.abs(my - cy) < 70 && n.text.length <= 30; // 同一行
        }).sort(function (x, y) { return x.top - y.top; });        // 昵称在上、简介在下
        if (cand.length) rows.push(cand[0].text);
    }
    return rows;
}

function collectNames(maxScroll) {
    var seen = {}, list = [], noNew = 0;
    maxScroll = maxScroll || 60;
    for (var i = 0; i < maxScroll; i++) {
        var rows = parseScreen(), added = 0;
        for (var j = 0; j < rows.length; j++) {
            if (!seen[rows[j]]) { seen[rows[j]] = 1; list.push(rows[j]); added++; }
        }
        console.log("第 " + (i + 1) + " 屏：识别 " + rows.length + "，新增 " + added + "，累计 " + list.length);
        if (hasText("暂时没有更多", 300)) { console.log("到底了"); break; }
        if (added === 0) { if (++noNew >= 2) break; } else { noNew = 0; }
        swipe(device.width / 2, device.height * 0.78, device.width / 2, device.height * 0.30, 600);
        sleep(1800);
    }
    return list;
}

function saveAll(names) {
    var txt = "抖音黑名单（" + names.length + " 人）\n抓取时间：" + new Date().toLocaleString() +
              "\n\n" + names.join("\n");
    try { files.write(OUT_TXT, txt); files.write(OUT_JSON, JSON.stringify(
        { at: new Date().toISOString(), count: names.length, names: names }, null, 2)); } catch (e) {
        console.log("写文件失败：" + e);
    }
    console.log("已保存 " + OUT_TXT);
    if (PANEL) {
        try {
            var r = http.postJson(PANEL + "/api/import", { names: names });
            console.log("已同步到电脑：" + (r && r.statusCode));
        } catch (e) { console.log("同步失败：" + e); }
    }
}

/* ---------------- 3. 按昵称拉黑 ---------------- */

function blockByName(nick) {
    console.log("搜索：" + nick);
    app.launch(PKG);
    sleep(5000);
    if (!tapText("搜索", 3000)) { toastLog("找不到搜索入口"); return false; }
    sleep(1500);
    var box = className("android.widget.EditText").findOne(4000);
    if (!box) { toastLog("找不到搜索框"); return false; }
    box.setText(nick);
    sleep(1000);
    tapText("搜索", 2500) || keyCode(66);
    sleep(4000);
    tapText("用户", 3000);
    sleep(2000);

    var cells = className("android.widget.TextView").find();
    for (var i = 0; i < cells.length; i++) {
        var t = (cells[i].text() || "").trim();
        if (t && t.indexOf(nick) >= 0) {
            try { cells[i].click(); } catch (e) {
                click(cells[i].bounds().centerX(), cells[i].bounds().centerY());
            }
            break;
        }
    }
    sleep(3500);
    click(Math.round(device.width * 0.96), Math.round(device.height * 0.045));  // 主页右上更多
    sleep(1800);
    if (tapText("拉黑", 3000) || tapText("拉黑该用户", 2000)) {
        sleep(1200);
        tapText("确定", 2000) || tapText("确认", 2000);
        toastLog("已拉黑：" + nick);
        return true;
    }
    if (hasText("解除拉黑", 1500)) { toastLog("之前已经拉黑过了：" + nick); return true; }
    toastLog("没找到「拉黑」入口：" + nick);
    return false;
}

/* ---------------- 入口 ---------------- */

function main() {
    if (!auto.service) { toastLog("请先开启无障碍服务"); return; }
    var arg = (typeof engines !== "undefined") ? engines.myEngine().execArgv : {};
    if (arg && arg.nick) { blockByName(arg.nick); return; }

    if (!openBlacklist()) return;
    var names = collectNames();
    saveAll(names);
    toastLog("抓完了：共 " + names.length + " 人");
}

main();