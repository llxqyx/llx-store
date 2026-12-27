import { AdminConsole } from "../components/admin-console";

// 数据分析报表独立页，不再堆在首页概览下方用锚点跳转。
export default function AdminAnalyticsPage() {
  return <AdminConsole section="overview" feature="analytics" />;
}
