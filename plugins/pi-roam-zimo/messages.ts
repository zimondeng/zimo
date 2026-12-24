// User-facing strings for the Zimo Pi Roam plugin.
import { zimoPlugin } from "./plugin.ts";

export const messages = zimoPlugin.messages({
	en: {
		kindTitle: "Zimo Hub",
		view: "Dashboard",
		tickRead: "Read",
		tickOperate: "Operate",
		tickApprove: "Approve",
		refresh: "Refresh",
		approvePlan: "Approve Plan",
		rejectPlan: "Reject Plan",
		cancelTask: "Cancel Task",
		saveSettings: "Save Settings",
		viewPlan: "View Plan",
		hidePlan: "Hide Plan",
		readOnlyNote: "Settings are read-only here.",
	},
	zh: {
		kindTitle: "Zimo 协作中心",
		view: "控制台",
		tickRead: "读取",
		tickOperate: "执行",
		tickApprove: "审批",
		refresh: "刷新",
		approvePlan: "批准方案",
		rejectPlan: "驳回方案",
		cancelTask: "取消任务",
		saveSettings: "保存设置",
		viewPlan: "查看方案",
		hidePlan: "收起方案",
		readOnlyNote: "此处设置仅只读。",
	},
});
