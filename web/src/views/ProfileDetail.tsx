import { useCallback, useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { apiGet, apiPost } from "@/lib/api";
import type { BotInfo, ProfileInfo } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { ConfigView } from "./ConfigView";
import { KitsCard } from "./KitsCard";

function uptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60}m`;
  return `${Math.floor(h / 24)}d${h % 24}h`;
}

export function ProfileDetail({ profile, onBack }: { profile: string; onBack: () => void }) {
  const [info, setInfo] = useState<ProfileInfo | null>(null);
  const [plugins, setPlugins] = useState<{ id: string; name: string; enabled: boolean; ready: boolean }[]>([]);
  const [pluginConfig, setPluginConfig] = useState<string | null>(null);
  useEffect(() => { void apiGet<{ plugins: typeof plugins }>("/api/plugins").then(r => setPlugins(r.plugins)).catch(() => undefined); }, []);
  const selectedPlugin = plugins.find(p => p.id === info?.handler?.plugin);
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [starting, setStarting] = useState(false);

  const loadRuntime = useCallback(async () => {
    const [pr, bt] = await Promise.all([
      apiGet<{ profiles: ProfileInfo[] }>("/api/profiles").catch(() => ({ profiles: [] })),
      apiGet<{ bots: BotInfo[] }>("/api/bots").catch(() => ({ bots: [] })),
    ]);
    setInfo(pr.profiles.find((p) => p.name === profile) ?? null);
    setBots(bt.bots.filter((b) => b.profileName === profile));
  }, [profile]);

  useEffect(() => {
    void loadRuntime();
    const t = setInterval(loadRuntime, 5000);
    return () => clearInterval(t);
  }, [loadRuntime]);

  async function confirmStop() {
    setStopping(true);
    try {
      await apiPost("/api/profiles/stop", { profile });
      toast.success(`已停止 ${profile}`);
      setConfirm(false);
      setTimeout(loadRuntime, 500);
    } catch (e) {
      toast.error(String((e as Error).message ?? e));
    } finally {
      setStopping(false);
    }
  }

  async function start() {
    setStarting(true);
    try {
      await apiPost("/api/profiles/start", { profile });
      toast.success(`已启动 ${profile}`);
      setTimeout(loadRuntime, 500);
    } catch (e) {
      toast.error(String((e as Error).message ?? e));
    } finally {
      setStarting(false);
    }
  }

  const running = info?.running ?? bots.length > 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" onClick={onBack} aria-label="返回">
          <ArrowLeft />
        </Button>
        <h1 className="text-2xl font-semibold">{profile}</h1>
        {info && <Badge variant="secondary">{info.handler?.kind === "script" ? "Script" : info.agentKind}</Badge>}
        {running ? <Badge variant="success">在线</Badge> : <Badge variant="outline">未运行</Badge>}
        {!running && (
          <Button className="ml-auto" size="sm" disabled={starting} onClick={start}>
            {starting ? "启动中…" : "启动"}
          </Button>
        )}
      </div>

      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <CardTitle>运行状态</CardTitle>
          {running && (
            <Button variant="destructive" size="sm" onClick={() => setConfirm(true)}>停止</Button>
          )}
        </CardHeader>
        <CardContent>
          {bots.length === 0 ? (
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">未运行。点右上角「启动」在主进程内上线。</p>
              <Button size="sm" disabled={starting} onClick={start}>{starting ? "启动中…" : "启动"}</Button>
            </div>
          ) : (
            <div className="space-y-2">
              {bots.map((b) => (
                <div key={b.id} className="rounded-md border px-3 py-2 text-sm">
                  <span className="font-medium">{b.botName ?? "（连接中）"}</span>
                  <span className="text-muted-foreground"> · pid {b.pid} · 运行 {uptime(b.uptimeMs)} · v{b.version}</span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>执行模式</CardTitle></CardHeader>
        <CardContent>
          <select className="rounded border bg-background p-2" disabled={running || !info}
            value={info?.handler?.kind === "script" ? info.handler.plugin ?? "local" : "agent"}
            onChange={async e => {
              const value = e.target.value;
              try {
                await apiPost("/api/profiles/handler", { profile, handler: value === "agent" ? { kind: "agent" } : { kind: "script", plugin: value } });
                await loadRuntime();
                toast.success("执行模式已保存");
              } catch (err) { toast.error(String(err)); }
            }}>
            <option value="agent">Agent</option>
            {info?.handler?.kind === "script" && !info.handler.plugin && <option value="local" disabled>本地程序</option>}
            {plugins.map(plugin => <option key={plugin.id} value={plugin.id} disabled={!plugin.ready}>{plugin.name}{!plugin.enabled ? "（已停用）" : !plugin.ready ? "（缺少依赖）" : ""}</option>)}
          </select>
          <p className="mt-2 text-sm text-muted-foreground">停止 Profile 后修改执行模式，启动后生效。</p>
          {selectedPlugin && (
            <div className="mt-3 space-y-2">
              <Badge variant={selectedPlugin.ready ? "success" : "outline"}>{selectedPlugin.ready ? "插件就绪" : "插件不可用"}</Badge>
              <Button className="ml-2" size="sm" variant="outline" onClick={async () => {
                try {
                  const result = await apiGet<{ config: Record<string, unknown> }>(
                    `/api/plugins/config?id=${encodeURIComponent(selectedPlugin.id)}&profile=${encodeURIComponent(profile)}`,
                  );
                  setPluginConfig(JSON.stringify(result.config, null, 2));
                } catch (err) { toast.error(String(err)); }
              }}>配置插件</Button>
              {pluginConfig !== null && <>
                <p className="text-xs text-muted-foreground">此处仅保存当前 Profile 的插件覆盖配置（留空对象 {"{}"} 继承全局配置并默认写入当前 Profile 工作目录）。</p>
                <textarea className="w-full rounded border bg-background p-2 font-mono text-sm" rows={10}
                  value={pluginConfig} onChange={e => setPluginConfig(e.target.value)} aria-label="插件 JSON 配置" />
                <Button size="sm" onClick={async () => {
                  try {
                    await apiPost("/api/plugins/config", { id: selectedPlugin.id, profile, config: JSON.parse(pluginConfig) });
                    setPluginConfig(null);
                    toast.success("插件配置已保存");
                  } catch (err) { toast.error(String(err)); }
                }}>保存配置</Button>
              </>}
            </div>
          )}
        </CardContent>
      </Card>
      <KitsCard profile={profile} />
      {info?.handler?.kind !== "script" && <ConfigView profile={profile} />}

      <Dialog open={confirm} onOpenChange={(o) => !o && setConfirm(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>停止 {profile}？</DialogTitle>
            <DialogDescription>
              将停止该 profile 正在运行的 bot。若它是后台服务，会一并禁用自动重启（不会被 KeepAlive 拉起）；
              下次可用 <code>lark-channel-bridge start</code> 重新启动。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)} disabled={stopping}>取消</Button>
            <Button variant="destructive" onClick={confirmStop} disabled={stopping}>
              {stopping ? "停止中…" : "确认停止"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
