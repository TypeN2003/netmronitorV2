import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLanguage } from '../context/LanguageContext';
import { useConfirmDelete } from '../components/common/ConfirmDeleteDialog';
import { useNetworkData } from '../context/NetworkDataContext';
import { useAuth } from '../context/AuthContext';
import {
  Wifi,
  Plus,
  Pencil,
  Trash2,
  RotateCw,
  Upload,
  ImageOff,
  Move,
  CheckCircle,
  X,
  MapPin,
  CheckCircle2,
  XCircle,
  Loader2,
  Radio,
} from 'lucide-react';
import { api, type ApProbe } from '../services/api';
import type { AccessPoint, FloorPlan } from '../types';

/**
 * Access points on floor plans, Up (green) / Down (red) — ทก. 2.3.5.1.2.
 *
 * Up/Down comes from one ICMP ping per AP on every polling cycle, so an AP only needs
 * its IP.
 */

const IMAGE_LIMIT_BYTES = 4 * 1024 * 1024;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

const inputClass =
  'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500';

const readAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const StatusDot: React.FC<{ ap: AccessPoint; size?: 'sm' | 'md' }> = ({ ap, size = 'md' }) => {
  const up = ap.status === 'online';
  const neverSeen = !up && (!ap.lastSeen || ap.lastSeen === 'Never');
  const dim = size === 'sm' ? 'w-2.5 h-2.5' : 'w-4 h-4';
  return (
    <span className={`relative inline-flex ${dim}`}>
      {!up && !neverSeen && <span className={`absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75 animate-ping`} />}
      <span
        className={`relative inline-flex rounded-full ${dim} border-2 border-white dark:border-slate-900 ${
          up ? 'bg-emerald-500' : neverSeen ? 'bg-slate-400' : 'bg-rose-500'
        }`}
      />
    </span>
  );
};

export const AccessPointsPage: React.FC = () => {
  const { t } = useLanguage();
  const { confirmDelete, deleteDialog } = useConfirmDelete();
  const {
    accessPoints,
    floors,
    createFloor,
    updateFloor,
    deleteFloor,
    saveAccessPoint,
    placeAccessPoint,
    probeAccessPoint,
    deleteAccessPoint,
  } = useNetworkData();
  const { isAdmin, isEngineer } = useAuth();
  const canEdit = isAdmin || isEngineer;

  const [floorId, setFloorId] = useState<string | null>(null);
  /** AP dots only move in edit mode, so a click on the plan never shifts one by accident */
  const [editingLayout, setEditingLayout] = useState(false);
  useEffect(() => {
    setEditingLayout(false);
  }, [floorId]);
  const [selectedApId, setSelectedApId] = useState<string | null>(null);
  /** An unplaced AP waiting for a click on the plan */
  const [placingApId, setPlacingApId] = useState<string | null>(null);
  /** The dot being dragged, drawn at this position until the server confirms the move */
  const [dragging, setDragging] = useState<{ id: string; x: number; y: number } | null>(null);
  // The live drag lives in a ref too: the pointerup listener is registered once, and
  // reading state there would see the position from when the drag started
  const dragRef = useRef<{ id: string; startX: number; startY: number; x: number; y: number; moved: boolean } | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [floorModal, setFloorModal] = useState<{ floor?: FloorPlan } | null>(null);
  const [apModal, setApModal] = useState<{ ap?: AccessPoint } | null>(null);

  /** Plan images by floor id + updatedAt, so a re-upload refetches */
  const [images, setImages] = useState<Record<string, string | null>>({});
  const planRef = useRef<HTMLDivElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    setTimeout(() => setNotice(null), 3500);
  };

  // Floors load asynchronously; pick the first one once they arrive, and fall back
  // if the selected floor is deleted
  useEffect(() => {
    if (floors.length === 0) {
      setFloorId(null);
    } else if (!floorId || !floors.some(f => f.id === floorId)) {
      setFloorId(floors[0].id);
    }
  }, [floors, floorId]);

  const floor = floors.find(f => f.id === floorId) ?? null;
  const imageKey = floor ? `${floor.id}@${floor.updatedAt}` : '';

  useEffect(() => {
    if (!floor || !floor.hasImage || imageKey in images) return;
    let cancelled = false;
    api.wireless
      .floorImage(floor.id)
      .then(({ imageData }) => !cancelled && setImages(prev => ({ ...prev, [imageKey]: imageData })))
      .catch(() => !cancelled && setImages(prev => ({ ...prev, [imageKey]: null })));
    return () => {
      cancelled = true;
    };
  }, [floor, imageKey, images]);

  const buildings = useMemo(() => {
    const map = new Map<string, FloorPlan[]>();
    for (const f of floors) map.set(f.building, [...(map.get(f.building) ?? []), f]);
    return [...map.entries()];
  }, [floors]);

  const apsOnFloor = accessPoints.filter(ap => ap.floorId === floorId);
  const placed = apsOnFloor.filter(ap => ap.x !== undefined && ap.y !== undefined);
  const unplaced = accessPoints.filter(ap => !ap.floorId || ap.x === undefined || ap.y === undefined);
  const upCount = accessPoints.filter(ap => ap.status === 'online').length;
  const selectedAp = accessPoints.find(ap => ap.id === selectedApId) ?? null;

  /** Pointer position as 0..1 of the plan image */
  const relativePoint = (clientX: number, clientY: number) => {
    const rect = planRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
    };
  };

  /**
   * Press on a dot: a short click selects the AP, moving more than a few pixels drags it.
   * Only Admin/Engineer get here; Viewers just select.
   */
  const startDrag = (e: React.PointerEvent, ap: AccessPoint) => {
    e.stopPropagation();
    if (!canEdit || placingApId || !editingLayout) {
      setSelectedApId(ap.id);
      return;
    }
    e.preventDefault();
    const x = ap.x ?? 0;
    const y = ap.y ?? 0;
    dragRef.current = { id: ap.id, startX: e.clientX, startY: e.clientY, x, y, moved: false };

    const move = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.moved && Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY) < 4) return;
      const p = relativePoint(ev.clientX, ev.clientY);
      if (!p) return;
      drag.moved = true;
      drag.x = p.x;
      drag.y = p.y;
      setDragging({ id: drag.id, x: p.x, y: p.y });
    };

    const up = async () => {
      window.removeEventListener('pointermove', move);
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag) return;
      if (!drag.moved) {
        setDragging(null);
        setSelectedApId(drag.id);
        return;
      }
      if (!floorId) {
        setDragging(null);
        return;
      }
      const result = await placeAccessPoint(drag.id, floorId, drag.x, drag.y);
      // Hold the dot where it was dropped until the saved position has arrived
      setDragging(null);
      if (!result.success) flash(false, result.error ?? t('apSaveFailed'));
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', () => void up(), { once: true });
  };

  const handlePlanClick = async (e: React.MouseEvent) => {
    if (!placingApId || !floorId) return;
    const p = relativePoint(e.clientX, e.clientY);
    if (!p) return;
    const id = placingApId;
    setPlacingApId(null);
    const result = await placeAccessPoint(id, floorId, p.x, p.y);
    flash(result.success, result.success ? t('apPlaced') : result.error ?? t('apSaveFailed'));
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file || !floor) return;
    if (file.size > IMAGE_LIMIT_BYTES) {
      flash(false, t('floorImageTooLarge'));
      return;
    }
    const result = await updateFloor(floor.id, { imageData: await readAsDataUrl(file) });
    flash(result.success, result.success ? t('floorImageSaved') : result.error ?? t('apSaveFailed'));
  };

  const handleProbe = async (ap: AccessPoint) => {
    setBusyId(ap.id);
    const result = await probeAccessPoint(ap.id);
    setBusyId(null);
    if (!result.success) flash(false, result.error ?? t('apSaveFailed'));
    else flash(Boolean(result.probe?.up), result.probe?.up ? `${ap.name}: ${t('apUp')} (${result.probe.responseMs} ms)` : `${ap.name}: ${result.probe?.error}`);
  };

  const handleDeleteAp = async (ap: AccessPoint) => {
    const ok = await confirmDelete({
      title: t('deleteApTitle'),
      details: [
        { label: t('delLabelName'), value: ap.name },
        { label: 'IP', value: ap.ip || '—' },
      ],
    });
    if (!ok) return;
    const result = await deleteAccessPoint(ap.id);
    if (!result.success) flash(false, result.error ?? t('apSaveFailed'));
    if (selectedApId === ap.id) setSelectedApId(null);
  };

  const handleDeleteFloor = async () => {
    if (!floor) return;
    const ok = await confirmDelete({
      title: t('deleteFloorTitle'),
      message: t('floorDeleteConfirm'),
      details: [{ label: t('delLabelFloor'), value: `${floor.building} / ${floor.name}` }],
    });
    if (!ok) return;
    const result = await deleteFloor(floor.id);
    if (!result.success) flash(false, result.error ?? t('apSaveFailed'));
  };

  const imageSrc = floor?.hasImage ? images[imageKey] : null;
  const imageLoading = Boolean(floor?.hasImage) && !(imageKey in images);

  return (
    <div className="space-y-5">
      {deleteDialog}
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <Wifi className="w-6 h-6 text-cyan-500" />
            {t('apClusters')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t('apPageSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <>
              <button
                onClick={() => setFloorModal({})}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:border-cyan-400"
              >
                <Plus className="w-4 h-4" />
                {t('floorAdd')}
              </button>
              <button
                onClick={() => setApModal({})}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
              >
                <Plus className="w-4 h-4" />
                {t('apAdd')}
              </button>
            </>
          )}
        </div>
      </div>

      {notice && (
        <div
          className={`p-3 rounded-lg text-xs flex items-center gap-2 border ${
            notice.ok
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-300'
          }`}
        >
          {notice.ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
          {notice.text}
        </div>
      )}

      {/* Totals */}
      <div className="grid grid-cols-3 gap-3">
        {[
          { label: t('apTotal'), value: accessPoints.length, tone: 'text-slate-900 dark:text-white' },
          { label: t('apUp'), value: upCount, tone: 'text-emerald-600 dark:text-emerald-400' },
          { label: t('apDown'), value: accessPoints.length - upCount, tone: 'text-rose-600 dark:text-rose-400' },
        ].map(card => (
          <div key={card.label} className="bg-white dark:bg-slate-900 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">{card.label}</div>
            <div className={`text-2xl font-bold font-mono tabular-nums ${card.tone}`}>{card.value}</div>
          </div>
        ))}
      </div>

      {floors.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 p-10 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center">
          <MapPin className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600 mb-2" />
          <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">{t('floorNoneYet')}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{canEdit ? t('floorNoneYetHint') : t('floorNoneYetViewer')}</p>
        </div>
      ) : (
        <>
          {/* Building / floor picker */}
          <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
            {buildings.map(([building, list]) => (
              <div key={building} className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 w-28 truncate" title={building}>
                  {building}
                </span>
                {list.map(f => {
                  const aps = accessPoints.filter(ap => ap.floorId === f.id);
                  const down = aps.filter(ap => ap.status !== 'online').length;
                  return (
                    <button
                      key={f.id}
                      onClick={() => {
                        setFloorId(f.id);
                        setSelectedApId(null);
                      }}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border ${
                        f.id === floorId
                          ? 'bg-cyan-600 border-cyan-600 text-white'
                          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-cyan-400'
                      }`}
                    >
                      {f.name}
                      <span className="font-mono text-[10px] opacity-80">{aps.length}</span>
                      {down > 0 && <span className="w-1.5 h-1.5 rounded-full bg-rose-500" title={`${down} ${t('apDown')}`} />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
            {/* Floor plan */}
            <div className="xl:col-span-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4">
              {floor && (
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    {floor.building} / {floor.name}
                    <span className="ml-2 text-xs font-normal text-slate-500">
                      {placed.length} {t('apOnPlan')}
                    </span>
                  </h2>
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {placed.length > 0 && editingLayout && (
                        <span className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                          <Move className="w-3.5 h-3.5" />
                          {t('apDragHint')}
                        </span>
                      )}
                      {/* Edit mode holds the layout tools: drag APs and replace the floor image */}
                      {editingLayout && (
                        <button
                          onClick={() => uploadRef.current?.click()}
                          className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300"
                        >
                          <Upload className="w-3.5 h-3.5" />
                          {floor.hasImage ? t('floorReplaceImage') : t('floorUploadImage')}
                        </button>
                      )}
                      <button
                        onClick={() => setEditingLayout(v => !v)}
                        className={`flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold border ${
                          editingLayout
                            ? 'bg-cyan-600 border-cyan-600 text-white hover:bg-cyan-500'
                            : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {editingLayout ? <CheckCircle className="w-3.5 h-3.5" /> : <Move className="w-3.5 h-3.5" />}
                        {editingLayout ? t('apEditLayoutDone') : t('apEditLayout')}
                      </button>
                      <button
                        onClick={() => setFloorModal({ floor })}
                        title={t('floorEdit')}
                        className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      {isAdmin && (
                        <button
                          onClick={handleDeleteFloor}
                          title={t('floorDelete')}
                          className="p-1.5 rounded-md border border-rose-200 dark:border-rose-900 text-rose-600"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <input
                        ref={uploadRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/svg+xml"
                        className="hidden"
                        onChange={e => {
                          void handleUpload(e.target.files?.[0]);
                          e.target.value = '';
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              {placingApId && (
                <div className="mb-2 p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300 flex items-center justify-between">
                  <span>
                    {t('apClickToPlace')}: <b>{accessPoints.find(a => a.id === placingApId)?.name}</b>
                  </span>
                  <button onClick={() => setPlacingApId(null)}>
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              {imageLoading ? (
                <div className="h-80 flex items-center justify-center text-slate-400">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              ) : imageSrc ? (
                <div
                  ref={planRef}
                  onClick={handlePlanClick}
                  className={`relative w-full select-none rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-white ${
                    placingApId ? 'cursor-crosshair' : ''
                  }`}
                >
                  <img src={imageSrc} alt={floor ? `${floor.building} ${floor.name}` : ''} className="w-full h-auto block" draggable={false} />
                  {placed.map(ap => {
                    const pos = dragging?.id === ap.id ? dragging : { x: ap.x ?? 0, y: ap.y ?? 0 };
                    const selected = ap.id === selectedApId;
                    return (
                      <div
                        key={ap.id}
                        style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%` }}
                        className={`group absolute -translate-x-1/2 -translate-y-1/2 touch-none ${
                          canEdit && editingLayout ? (dragging?.id === ap.id ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-pointer'
                        } ${selected || dragging?.id === ap.id ? 'z-20' : 'z-10 hover:z-30'}`}
                        onPointerDown={e => startDrag(e, ap)}
                        onClick={e => e.stopPropagation()}
                        title={`${ap.name} · ${ap.ip} · ${ap.status === 'online' ? t('apUp') : t('apDown')}`}
                      >
                        <span className={selected ? 'ring-4 ring-cyan-400/50 rounded-full' : ''}>
                          <StatusDot ap={ap} />
                        </span>
                        {/* Name only on hover (or while selected / dragged), so the plan stays readable */}
                        <span
                          className={`absolute top-full left-1/2 -translate-x-1/2 mt-0.5 px-1 rounded text-[9px] font-semibold whitespace-nowrap shadow-sm pointer-events-none ${
                            ap.status === 'online' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
                          } ${selected || dragging?.id === ap.id ? 'block' : 'hidden group-hover:block'}`}
                        >
                          {ap.name}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="h-80 flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-center px-6">
                  <ImageOff className="w-8 h-8 text-slate-300 dark:text-slate-600" />
                  <p className="text-xs text-slate-500 dark:text-slate-400">{canEdit ? t('floorNoImageHint') : t('floorNoImage')}</p>
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-slate-500 dark:text-slate-400">
                <span className="flex items-center gap-1.5"><StatusDot ap={{ status: 'online' } as AccessPoint} size="sm" /> {t('apUp')}</span>
                <span className="flex items-center gap-1.5"><StatusDot ap={{ status: 'offline', lastSeen: 'x' } as AccessPoint} size="sm" /> {t('apDown')}</span>
                <span className="flex items-center gap-1.5"><StatusDot ap={{ status: 'offline', lastSeen: 'Never' } as AccessPoint} size="sm" /> {t('apNeverSeen')}</span>
                <span className="ml-auto">{t('apProbeNote')}</span>
              </div>
            </div>

            {/* Side panel: selected AP, APs on this floor, unplaced APs */}
            <div className="space-y-4">
              {selectedAp && (
                <div className="bg-white dark:bg-slate-900 rounded-xl border border-cyan-300 dark:border-cyan-800 p-4 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                      <StatusDot ap={selectedAp} size="sm" /> {selectedAp.name}
                    </span>
                    <button onClick={() => setSelectedApId(null)} className="text-slate-400 hover:text-slate-600">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <dl className="grid grid-cols-3 gap-y-1 text-slate-600 dark:text-slate-300">
                    <dt className="text-slate-400">{t('ipAddress')}</dt>
                    <dd className="col-span-2 font-mono">{selectedAp.ip}</dd>
                    <dt className="text-slate-400">{t('status')}</dt>
                    <dd className={`col-span-2 font-semibold ${selectedAp.status === 'online' ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {selectedAp.status === 'online' ? t('apUp') : t('apDown')}
                    </dd>
                    <dt className="text-slate-400">{t('apResponse')}</dt>
                    <dd className="col-span-2 font-mono">{selectedAp.status === 'online' && typeof selectedAp.pingMs === 'number' ? `${selectedAp.pingMs} ms` : '—'}</dd>
                    <dt className="text-slate-400">{t('apLastSeen')}</dt>
                    <dd className="col-span-2 font-mono">{selectedAp.lastSeen === 'Never' ? t('apNeverSeen') : selectedAp.lastSeen}</dd>
                    {selectedAp.assetNumber && (
                      <>
                        <dt className="text-slate-400">{t('assetNumber')}</dt>
                        <dd className="col-span-2 font-mono">{selectedAp.assetNumber}</dd>
                      </>
                    )}
                    {selectedAp.location && selectedAp.location !== '-' && (
                      <>
                        <dt className="text-slate-400">{t('location')}</dt>
                        <dd className="col-span-2">{selectedAp.location}</dd>
                      </>
                    )}
                  </dl>
                  {selectedAp.lastError && (
                    <p className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-[11px]">{selectedAp.lastError}</p>
                  )}
                </div>
              )}

              <ApList
                title={floor ? `${t('apOnThisFloor')} (${apsOnFloor.length})` : t('apOnThisFloor')}
                aps={apsOnFloor}
                empty={t('apNoneOnFloor')}
                canEdit={canEdit}
                isAdmin={isAdmin}
                busyId={busyId}
                selectedId={selectedApId}
                onSelect={setSelectedApId}
                onProbe={handleProbe}
                onEdit={ap => setApModal({ ap })}
                onDelete={handleDeleteAp}
              />

              {unplaced.length > 0 && (
                <ApList
                  title={`${t('apUnplaced')} (${unplaced.length})`}
                  aps={unplaced}
                  empty=""
                  canEdit={canEdit}
                  isAdmin={isAdmin}
                  busyId={busyId}
                  selectedId={selectedApId}
                  onSelect={setSelectedApId}
                  onProbe={handleProbe}
                  onEdit={ap => setApModal({ ap })}
                  onDelete={handleDeleteAp}
                  onPlace={canEdit && imageSrc ? ap => setPlacingApId(ap.id) : undefined}
                />
              )}
            </div>
          </div>
        </>
      )}

      {/* With no floors yet, APs can still be added and listed */}
      {floors.length === 0 && accessPoints.length > 0 && (
        <ApList
          title={`${t('apUnplaced')} (${accessPoints.length})`}
          aps={accessPoints}
          empty=""
          canEdit={canEdit}
          isAdmin={isAdmin}
          busyId={busyId}
          selectedId={selectedApId}
          onSelect={setSelectedApId}
          onProbe={handleProbe}
          onEdit={ap => setApModal({ ap })}
          onDelete={handleDeleteAp}
        />
      )}

      {floorModal && (
        <FloorModal
          floor={floorModal.floor}
          onClose={() => setFloorModal(null)}
          onSave={async (input, imageFile) => {
            if (imageFile && imageFile.size > IMAGE_LIMIT_BYTES) return t('floorImageTooLarge');
            const imageData = imageFile ? await readAsDataUrl(imageFile) : undefined;
            if (floorModal.floor) {
              const result = await updateFloor(floorModal.floor.id, { ...input, ...(imageData ? { imageData } : {}) });
              return result.success ? null : result.error ?? t('apSaveFailed');
            }
            const result = await createFloor({ ...input, ...(imageData ? { imageData } : {}) });
            if (result.success && result.floor) setFloorId(result.floor.id);
            return result.success ? null : result.error ?? t('apSaveFailed');
          }}
        />
      )}

      {apModal && (
        <ApModal
          ap={apModal.ap}
          floors={floors}
          defaultFloorId={floorId}
          onClose={() => setApModal(null)}
          onSave={async (input, id) => {
            const result = await saveAccessPoint(input, id);
            if (result.success && result.accessPoint) {
              const created = result.accessPoint;
              flash(
                created.status === 'online',
                created.status === 'online' ? `${created.name}: ${t('apUp')}` : `${created.name}: ${created.lastError ?? t('apDown')}`
              );
            }
            return result.success ? null : result.error ?? t('apSaveFailed');
          }}
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------- AP list

interface ApListProps {
  title: string;
  aps: AccessPoint[];
  empty: string;
  canEdit: boolean;
  isAdmin: boolean;
  busyId: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onProbe: (ap: AccessPoint) => void;
  onEdit: (ap: AccessPoint) => void;
  onDelete: (ap: AccessPoint) => void;
  onPlace?: (ap: AccessPoint) => void;
}

const ApList: React.FC<ApListProps> = ({
  title,
  aps,
  empty,
  canEdit,
  isAdmin,
  busyId,
  selectedId,
  onSelect,
  onProbe,
  onEdit,
  onDelete,
  onPlace,
}) => {
  const { t } = useLanguage();
  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800">
      <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200">
        {title}
      </div>
      {aps.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-slate-500">{empty}</p>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800 max-h-96 overflow-y-auto">
          {aps.map(ap => (
            <li
              key={ap.id}
              onClick={() => onSelect(ap.id)}
              className={`px-4 py-2 flex items-center gap-2.5 text-xs cursor-pointer ${
                ap.id === selectedId ? 'bg-cyan-50 dark:bg-cyan-950/30' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
              }`}
            >
              <StatusDot ap={ap} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">{ap.name}</div>
                <div className="font-mono text-[10px] text-slate-500 truncate">
                  {ap.ip}
                  {ap.floorId ? ` · ${ap.building} / ${ap.floor}` : ''}
                </div>
              </div>
              <div className="flex items-center gap-0.5" onClick={e => e.stopPropagation()}>
                {onPlace && (
                  <button onClick={() => onPlace(ap)} title={t('apPlaceOnPlan')} className="p-1 rounded text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40">
                    <MapPin className="w-3.5 h-3.5" />
                  </button>
                )}
                {canEdit && (
                  <>
                    <button onClick={() => onProbe(ap)} title={t('apCheckNow')} className="p-1 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
                      {busyId === ap.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCw className="w-3.5 h-3.5" />}
                    </button>
                    <button onClick={() => onEdit(ap)} title={t('apEdit')} className="p-1 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
                {isAdmin && (
                  <button onClick={() => onDelete(ap)} title={t('apDelete')} className="p-1 rounded text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

// ---------------------------------------------------------------- floor dialog

const FloorModal: React.FC<{
  floor?: FloorPlan;
  onClose: () => void;
  onSave: (input: { building: string; name: string; sortOrder: number }, image?: File) => Promise<string | null>;
}> = ({ floor, onClose, onSave }) => {
  const { t } = useLanguage();
  const [building, setBuilding] = useState(floor?.building ?? '');
  const [name, setName] = useState(floor?.name ?? '');
  const [sortOrder, setSortOrder] = useState(String(floor?.sortOrder ?? 0));
  const [image, setImage] = useState<File | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const message = await onSave({ building: building.trim(), name: name.trim(), sortOrder: Number(sortOrder) || 0 }, image);
    setSaving(false);
    if (message) setError(message);
    else onClose();
  };

  return (
    <Modal title={floor ? t('floorEdit') : t('floorAdd')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 text-xs">
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('floorBuilding')} *</span>
            <input required value={building} onChange={e => setBuilding(e.target.value)} placeholder={t('floorBuildingPlaceholder')} className={inputClass} />
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('floorName')} *</span>
            <input required value={name} onChange={e => setName(e.target.value)} placeholder={t('floorNamePlaceholder')} className={inputClass} />
          </label>
        </div>
        <label className="block">
          <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('floorOrder')}</span>
          <input type="number" value={sortOrder} onChange={e => setSortOrder(e.target.value)} className={`${inputClass} font-mono`} />
        </label>
        <label className="block">
          <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('floorImage')}</span>
          <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={e => setImage(e.target.files?.[0])} className="text-xs" />
          <span className="block mt-1 text-[10px] text-slate-400">{t('floorImageHint')}</span>
        </label>
        {error && <p className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">{error}</p>}
        <ModalActions saving={saving} onClose={onClose} />
      </form>
    </Modal>
  );
};

// ---------------------------------------------------------------- AP dialog

const ApModal: React.FC<{
  ap?: AccessPoint;
  floors: FloorPlan[];
  defaultFloorId: string | null;
  onClose: () => void;
  onSave: (input: Parameters<ReturnType<typeof useNetworkData>['saveAccessPoint']>[0], id?: string) => Promise<string | null>;
}> = ({ ap, floors, defaultFloorId, onClose, onSave }) => {
  const { t } = useLanguage();
  const [name, setName] = useState(ap?.name ?? '');
  const [ip, setIp] = useState(ap?.ip ?? '');
  const [floorId, setFloorId] = useState<string>(ap?.floorId ?? defaultFloorId ?? '');
  const [location, setLocation] = useState(ap?.location && ap.location !== '-' ? ap.location : '');
  const [model, setModel] = useState(ap?.model ?? '');
  const [assetNumber, setAssetNumber] = useState(ap?.assetNumber ?? '');
  const [probe, setProbe] = useState<ApProbe | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const test = async () => {
    setTesting(true);
    setProbe(null);
    try {
      setProbe(await api.wireless.testPing(ip.trim()));
    } catch (e) {
      setProbe({ up: false, responseMs: 0, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!IPV4.test(ip.trim())) {
      setError(t('cfgBadIp'));
      return;
    }
    setSaving(true);
    const message = await onSave(
      {
        name: name.trim(),
        ip: ip.trim(),
        location: location.trim() || undefined,
        model: model.trim() || undefined,
        assetNumber: assetNumber.trim(),
        // Moving to another floor drops the old position; it is placed again on the new plan
        ...(floorId !== (ap?.floorId ?? '') ? { floorId: floorId || null, x: null, y: null } : {}),
      },
      ap?.id
    );
    setSaving(false);
    if (message) setError(message);
    else onClose();
  };

  return (
    <Modal title={ap ? t('apEdit') : t('apAdd')} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('apName')} *</span>
            <input required value={name} onChange={e => setName(e.target.value)} placeholder="AP-FITM-1F-01" className={inputClass} />
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('ipAddress')} *</span>
            <input required value={ip} onChange={e => setIp(e.target.value)} placeholder="10.10.50.21" className={`${inputClass} font-mono`} />
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('apFloor')}</span>
            <select value={floorId} onChange={e => setFloorId(e.target.value)} className={inputClass}>
              <option value="">{t('apNoFloor')}</option>
              {floors.map(f => (
                <option key={f.id} value={f.id}>
                  {f.building} / {f.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('location')}</span>
            <input value={location} onChange={e => setLocation(e.target.value)} placeholder={t('apLocationPlaceholder')} className={inputClass} />
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('model')}</span>
            <input value={model} onChange={e => setModel(e.target.value)} placeholder="RUCKUS R650" className={inputClass} />
          </label>
          <label className="block">
            <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('assetNumber')}</span>
            <input value={assetNumber} maxLength={60} onChange={e => setAssetNumber(e.target.value)} placeholder={t('assetNumberPlaceholder')} className={inputClass} />
          </label>
        </div>

        <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
          <p className="mb-2 text-[11px] text-slate-500 dark:text-slate-400">{t('apPingHint')}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={test}
              disabled={testing || !IPV4.test(ip.trim())}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-semibold disabled:opacity-50"
            >
              {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Radio className="w-3.5 h-3.5" />}
              {t('apTestPing')}
            </button>
            {probe && (
              <span className={probe.up ? 'text-emerald-600' : 'text-rose-600'}>
                {probe.up ? `${t('apUp')} · ${probe.responseMs} ms` : probe.error}
              </span>
            )}
          </div>
        </div>

        {error && <p className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">{error}</p>}
        <ModalActions saving={saving} onClose={onClose} />
      </form>
    </Modal>
  );
};

// ---------------------------------------------------------------- small shared bits

const Modal: React.FC<{ title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }> = ({
  title,
  onClose,
  wide,
  children,
}) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4" onClick={onClose}>
    <div
      onClick={e => e.stopPropagation()}
      className={`w-full ${wide ? 'max-w-2xl' : 'max-w-md'} max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl p-5`}
    >
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{title}</h3>
        <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
          <X className="w-4 h-4" />
        </button>
      </div>
      {children}
    </div>
  </div>
);

const ModalActions: React.FC<{ saving: boolean; onClose: () => void }> = ({ saving, onClose }) => {
  const { t } = useLanguage();
  return (
    <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
      <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
        {t('cancel')}
      </button>
      <button type="submit" disabled={saving} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-60">
        {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
        {t('save')}
      </button>
    </div>
  );
};
