import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "@/lib/api";
import type { KitInfo, KitsResponse } from "@/lib/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/sonner";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 能力包卡片：查看/安装/卸载 profile 默认工作区里的 kits。 */
export function KitsCard({ profile }: { profile: string }) {
  const [data, setData] = useState<KitsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Kit id, "sync", or null while idle.
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<KitInfo | null>(null);
  const [purgeData, setPurgeData] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await apiGet<KitsResponse>(`/api/kits?profile=${encodeURIComponent(profile)}`));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [profile]);

  useEffect(() => {
    void load();
  }, [load]);

  async function install(id: string) {
    setBusy(id);
    try {
      await apiPost("/api/kits/install", { profile, id });
      toast.success("能力包已安装");
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function syncAgents() {
    setBusy("sync");
    try {
      const result = await apiPost<{ changed: boolean }>("/api/kits/sync", { profile });
      toast.success(result.changed ? "已同步 AGENTS.md 的能力包区块" : "AGENTS.md 的能力包区块已是最新");
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function openUninstall(kit: KitInfo) {
    setPending(kit);
    setPurgeData(false);
  }

  async function confirmUninstall() {
    if (!pending) return;
    setBusy(pending.id);
    try {
      await apiPost("/api/kits/uninstall", {
        profile,
        id: pending.id,
        ...(purgeData ? { purgeData: true } : {}),
      });
      toast.success(`已卸载 ${pending.name}`);
      setPending(null);
      await load();
    } catch (err) {
      // 409 = the pack still has data; keep the dialog open so the box can be ticked.
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>能力包（kits）</CardTitle>
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void syncAgents()}>
          {busy === "sync" ? "同步中…" : "同步 AGENTS.md 区块"}
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {data && (
          <p className="truncate text-xs text-muted-foreground" title={data.workspace}>
            工作区：{data.workspace}
          </p>
        )}

        {data === null ? (
          loadError ? (
            <p className="text-sm text-destructive">无法读取能力包：{loadError}</p>
          ) : (
            <p className="text-sm text-muted-foreground">加载中…</p>
          )
        ) : (
          <>
            {data.kits.length === 0 ? (
              <p className="text-sm text-muted-foreground">尚未安装能力包。</p>
            ) : (
              <div className="space-y-2">
                {data.kits.map((kit) => (
                  <div
                    key={kit.id}
                    className="flex items-start justify-between gap-3 rounded-md border px-3 py-2"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{kit.name}</span>
                        <span className="text-xs text-muted-foreground">v{kit.version}</span>
                        {kit.missingDeps.length > 0 && (
                          <Badge variant="outline" className="border-destructive text-destructive">
                            缺少依赖：{kit.missingDeps.join("、")}
                          </Badge>
                        )}
                      </div>
                      {kit.description && (
                        <p className="text-sm text-muted-foreground">{kit.description}</p>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => openUninstall(kit)}
                    >
                      卸载
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {data.available.length > 0 && (
              <div className="space-y-2 pt-1">
                <p className="text-xs text-muted-foreground">未安装的内置能力包</p>
                {data.available.map((kit) => (
                  <div
                    key={kit.id}
                    className="flex items-start justify-between gap-3 rounded-md border border-dashed px-3 py-2"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{kit.name}</span>
                        <span className="text-xs text-muted-foreground">v{kit.version}</span>
                        {kit.requires?.python && (
                          <Badge variant="secondary">Python {kit.requires.python}+</Badge>
                        )}
                      </div>
                      {kit.description && (
                        <p className="text-sm text-muted-foreground">{kit.description}</p>
                      )}
                    </div>
                    <Button size="sm" disabled={busy !== null} onClick={() => void install(kit.id)}>
                      安装
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </CardContent>

      <Dialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>卸载 {pending?.name}？</DialogTitle>
            <DialogDescription>
              将删除 <code>kits/{pending?.id}/</code> 下的代码与规则（AGENTS.md），并同步更新工作区
              AGENTS.md 中的能力包区块。
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4"
              checked={purgeData}
              disabled={busy !== null}
              onChange={(e) => setPurgeData(e.target.checked)}
            />
            同时删除数据（<code>data/</code>）
          </label>
          <p className="text-xs text-muted-foreground">
            若该能力包已有数据，不勾选时会被拒绝并提示；确认不再需要这些数据再勾选。
          </p>
          <DialogFooter>
            <Button variant="outline" disabled={busy !== null} onClick={() => setPending(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={busy !== null}
              onClick={() => void confirmUninstall()}
            >
              {busy === pending?.id ? "卸载中…" : "确认卸载"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
