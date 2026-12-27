import { notFound } from "next/navigation";
import { AdminConsole } from "../../components/admin-console";
import { adminFeatureParams, isAdminFeature } from "../../lib/admin-features";

export function generateStaticParams() {
  return adminFeatureParams("commercial");
}

// 独立功能页：只渲染该功能，不与同模块其他功能堆在同一页。
export default async function AdminFeaturePage({ params }: { params: Promise<{ feature: string }> }) {
  const { feature } = await params;
  if (!isAdminFeature("commercial", feature)) notFound();
  return <AdminConsole section="commercial" feature={feature} />;
}
