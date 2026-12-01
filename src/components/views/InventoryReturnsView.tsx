import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Barcode,
  Camera,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  ImagePlus,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Package,
  Pencil,
  Plus,
  Printer,
  RotateCcw,
  ScanLine,
  Sparkles,
  Table2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  BulkImportResult,
  BulkProductImportRow,
  BusinessWorkspaceSnapshot,
  ParsedBillResult,
  ProductImageSource,
  ProductRecord,
} from '../../../shared/types.ts';
import {
  buildProductImageGallery,
  PRODUCT_IMAGE_LIBRARY,
  resolveProductPrimaryImage,
  suggestLibraryProductImage,
} from '../../../shared/productImageCatalog.ts';
import type { TranslationPack } from '../../i18n/translations.ts';
import { apiFetchJson, resolveApiAssetUrl } from '../../lib/api.ts';
import { apiMutationWithOfflineQueue } from '../../lib/offlineSync.ts';
import { AudioCaptureSession, mapMicError } from '../../utils/audioRecorder.ts';
import { downloadStructuredReportPdf, printTargetOnly } from '../../utils/pdfPrint.ts';

interface InventoryReturnsViewProps {
  mode: 'inventory' | 'returns';
  snapshot: BusinessWorkspaceSnapshot;
  t: TranslationPack;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}

type ImportTab = 'bill' | 'voice' | 'spreadsheet' | 'barcode' | 'quick';

interface StagedImportRow {
  rowKey: string;
  name: string;
  brand: string;
  sku: string;
  barcode: string;
  category: string;
  unit: string;
  quantity: string;
  purchasePrice: string;
  sellingPrice: string;
  minStockLevel: string;
  warning?: string;
}

interface SpreadsheetMapping {
  name: number;
  brand: number;
  sku: number;
  barcode: number;
  category: number;
  unit: number;
  quantity: number;
  purchasePrice: number;
  sellingPrice: number;
  minStockLevel: number;
}

interface BrowserBarcodeDetector {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

function makeRowKey(prefix = 'row'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

async function compressImageFileToDataUrl(
  file: File,
  maxDimension = 640,
  maxBytes = 175 * 1024
): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = objectUrl;
    });
    const ratio = Math.min(1, maxDimension / Math.max(img.width || 1, img.height || 1));
    const width = Math.max(1, Math.round(img.width * ratio));
    const height = Math.max(1, Math.round(img.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas compression is unavailable.');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    let quality = 0.82;
    let dataUrl = canvas.toDataURL('image/jpeg', quality);
    while (dataUrl.length > maxBytes * 1.37 && quality > 0.35) {
      quality -= 0.12;
      dataUrl = canvas.toDataURL('image/jpeg', quality);
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function fileToScanPayload(file: File): Promise<{ fileBase64: string; mimeType: string }> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (!isPdf && file.size > 1.2 * 1024 * 1024) {
    const compressedUrl = await compressImageFileToDataUrl(file, 1600, 950 * 1024);
    return {
      fileBase64: compressedUrl.split(',')[1] || '',
      mimeType: 'image/jpeg',
    };
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const base64 = result.split(',')[1] || '';
      if (!base64) {
        reject(new Error('Failed to read selected file.'));
        return;
      }
      resolve({
        fileBase64: base64,
        mimeType: file.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
      });
    };
    reader.onerror = () => reject(new Error('Could not read uploaded file.'));
    reader.readAsDataURL(file);
  });
}

function guessColumnIndex(headers: string[], patterns: RegExp[]): number {
  for (const pat of patterns) {
    const idx = headers.findIndex((h) => pat.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

function toStagedRow(r: BulkProductImportRow): StagedImportRow {
  const qty = Number(r.quantity);
  const name = String(r.name || '').trim();
  const warnings: string[] = [];
  if (!name) warnings.push('Missing product name');
  if (!Number.isFinite(qty) || qty < 0) warnings.push('Invalid qty');
  return {
    rowKey: makeRowKey('imp'),
    name,
    brand: r.brand || '',
    sku: r.sku || '',
    barcode: r.barcode || '',
    category: r.category || 'General Groceries',
    unit: r.unit || 'pcs',
    quantity: Number.isFinite(qty) ? String(qty) : '1',
    purchasePrice: r.purchasePrice !== undefined ? String(r.purchasePrice) : '0',
    sellingPrice: r.sellingPrice !== undefined ? String(r.sellingPrice) : '0',
    minStockLevel: r.minStockLevel !== undefined ? String(r.minStockLevel) : '5',
    warning: warnings.length > 0 ? warnings.join(' · ') : undefined,
  };
}

const PRODUCT_CATEGORY_PRESETS = [
  'Grains & Staples',
  'Cooking Oil & Ghee',
  'Spices & Masala',
  'Dairy & Bakery',
  'Snacks & Beverages',
  'Personal & Home Care',
  'Fruits & Vegetables',
  'Electronics & Hardware',
  'Pharmacy & Health',
  'Clothing & Retail',
  'General Groceries',
];

const PRODUCT_UNIT_OPTIONS = ['kg', 'g', 'ltr', 'ml', 'pkt', 'pcs', 'box', 'dozen'];

function isSafeImageSrc(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('/')) return true;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const InventoryReturnsView: React.FC<InventoryReturnsViewProps> = ({
  mode,
  snapshot,
  t,
  apiHeaders,
  onSnapshotUpdate,
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [inventoryFilter, setInventoryFilter] = useState<'active' | 'low' | 'archived'>('active');
  const [brokenImages, setBrokenImages] = useState<Record<string, boolean>>({});
  const [detailProduct, setDetailProduct] = useState<ProductRecord | null>(null);
  const [detailImageIdx, setDetailImageIdx] = useState(0);

  // Inventory form
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [prodName, setProdName] = useState('');
  const [prodBrand, setProdBrand] = useState('');
  const [prodSku, setProdSku] = useState('');
  const [prodBarcode, setProdBarcode] = useState('');
  const [prodCategory, setProdCategory] = useState('Grains & Staples');
  const [customCategoryMode, setCustomCategoryMode] = useState(false);
  const [prodUnit, setProdUnit] = useState('kg');
  const [prodCost, setProdCost] = useState('');
  const [prodSell, setProdSell] = useState('');
  const [prodOriginalPrice, setProdOriginalPrice] = useState('');
  const [prodStock, setProdStock] = useState('');
  const [prodMin, setProdMin] = useState('5');
  const [prodDesc, setProdDesc] = useState('');
  const [prodImageUrl, setProdImageUrl] = useState('');
  const [prodImageSource, setProdImageSource] = useState<ProductImageSource>('placeholder');
  const [prodAdditionalImages, setProdAdditionalImages] = useState<string[]>([]);
  const [prodShowInStorefront, setProdShowInStorefront] = useState(true);
  const [prodAvailableForOrdering, setProdAvailableForOrdering] = useState(true);
  const [imageUploading, setImageUploading] = useState(false);
  const [galleryUploading, setGalleryUploading] = useState(false);
  const [showLibraryPicker, setShowLibraryPicker] = useState(false);
  const [aiAssistBusy, setAiAssistBusy] = useState(false);
  const [assistHint, setAssistHint] = useState<string | null>(null);
  const [busyProductId, setBusyProductId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const confirmDeleteTimerRef = useRef<number | null>(null);
  const saveLockRef = useRef(false);
  const returnLockRef = useRef(false);
  const importLockRef = useRef(false);
  const rowLocksRef = useRef<Set<string>>(new Set());

  const suggestedLibraryItem = useMemo(
    () => (prodName.trim() ? suggestLibraryProductImage(prodName, prodCategory) : null),
    [prodName, prodCategory]
  );

  // Smart Inventory Import states
  const [showSmartImport, setShowSmartImport] = useState(false);
  const [importTab, setImportTab] = useState<ImportTab>('bill');
  const [importBusy, setImportBusy] = useState(false);
  const [stagedRows, setStagedRows] = useState<StagedImportRow[]>([]);
  const [duplicateMode, setDuplicateMode] = useState<'add_stock' | 'replace_stock' | 'skip'>('add_stock');
  const [importNote, setImportNote] = useState('');
  const [billMeta, setBillMeta] = useState<{ supplierName?: string; billDate?: string; notes?: string } | null>(null);
  const [importSummary, setImportSummary] = useState<BulkImportResult | null>(null);

  // Voice bulk entry states
  const [voiceBulkText, setVoiceBulkText] = useState('');
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceAudioLevel, setVoiceAudioLevel] = useState(0);
  const voiceSessionRef = useRef<AudioCaptureSession | null>(null);

  // CSV/Excel states
  const [sheetFileName, setSheetFileName] = useState('');
  const [sheetHeaders, setSheetHeaders] = useState<string[]>([]);
  const [sheetRawRows, setSheetRawRows] = useState<string[][]>([]);
  const [sheetMap, setSheetMap] = useState<SpreadsheetMapping>({
    name: -1,
    brand: -1,
    sku: -1,
    barcode: -1,
    category: -1,
    unit: -1,
    quantity: -1,
    purchasePrice: -1,
    sellingPrice: -1,
    minStockLevel: -1,
  });

  // Barcode camera / manual lookup states
  const [manualBarcode, setManualBarcode] = useState('');
  const [scannerActive, setScannerActive] = useState(false);
  const [barcodeSupported] = useState<boolean>(
    () => typeof window !== 'undefined' && 'BarcodeDetector' in window
  );
  const [barcodeMatchNote, setBarcodeMatchNote] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerStreamRef = useRef<MediaStream | null>(null);
  const scannerRafRef = useRef<number | null>(null);

  // Sales Return form & memoized inventory filters
  const activeProducts = useMemo(
    () => snapshot.products.filter((p) => p.isActive !== false),
    [snapshot.products]
  );
  const archivedProducts = useMemo(
    () => snapshot.products.filter((p) => p.isActive === false),
    [snapshot.products]
  );
  const visibleProducts = useMemo(() => {
    if (inventoryFilter === 'archived') return archivedProducts;
    if (inventoryFilter === 'low') {
      return activeProducts.filter((p) => p.availableStock <= p.minStockLevel);
    }
    return activeProducts;
  }, [inventoryFilter, activeProducts, archivedProducts]);

  const returnableSales = useMemo(
    () =>
      snapshot.sales.filter(
        (s) => s.status !== 'cancelled' && s.items.some((it) => it.quantity - it.returnedQuantity > 0.0001)
      ),
    [snapshot.sales]
  );
  const [retSaleId, setRetSaleId] = useState(returnableSales[0]?.id || '');
  const selectedSale = useMemo(
    () => returnableSales.find((s) => s.id === retSaleId) || returnableSales[0],
    [returnableSales, retSaleId]
  );
  const [retItemId, setRetItemId] = useState('');
  const selectedItem = useMemo(
    () =>
      selectedSale?.items.find((i) => i.id === retItemId && i.quantity - i.returnedQuantity > 0.0001) ||
      selectedSale?.items.find((i) => i.quantity - i.returnedQuantity > 0.0001) ||
      selectedSale?.items[0],
    [selectedSale, retItemId]
  );
  const [retQty, setRetQty] = useState('1');
  const [retRefundMode, setRetRefundMode] = useState<'Cash' | 'UPI' | 'CreditAdjustment'>('Cash');
  const [retReason, setRetReason] = useState('');

  const stopBarcodeScanner = () => {
    if (scannerRafRef.current !== null) {
      window.cancelAnimationFrame(scannerRafRef.current);
      scannerRafRef.current = null;
    }
    if (scannerStreamRef.current) {
      scannerStreamRef.current.getTracks().forEach((tr) => tr.stop());
      scannerStreamRef.current = null;
    }
    setScannerActive(false);
  };

  useEffect(() => {
    if (!detailProduct) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setDetailProduct(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailProduct]);

  useEffect(() => {
    return () => {
      stopBarcodeScanner();
      voiceSessionRef.current?.cancel();
      if (confirmDeleteTimerRef.current !== null) {
        window.clearTimeout(confirmDeleteTimerRef.current);
      }
    };
  }, []);

  const handleStartEditProduct = (p: ProductRecord) => {
    setEditingProdId(p.id);
    setProdName(p.name);
    setProdBrand(p.brand || '');
    setProdSku(p.sku || '');
    setProdBarcode(p.barcode || '');
    const cat = p.category || 'General Groceries';
    setProdCategory(cat);
    setCustomCategoryMode(!PRODUCT_CATEGORY_PRESETS.includes(cat));
    setProdUnit(p.unit || 'pcs');
    setProdCost(String(p.purchasePrice));
    setProdSell(String(p.sellingPrice));
    setProdOriginalPrice(p.originalPrice ? String(p.originalPrice) : '');
    setProdStock(String(p.availableStock));
    setProdMin(String(p.minStockLevel));
    setProdDesc(p.description || '');
    const resolvedImg = resolveProductPrimaryImage(p);
    setProdImageUrl(resolvedImg.url);
    setProdImageSource(resolvedImg.source);
    setProdAdditionalImages(Array.isArray(p.additionalImages) ? p.additionalImages.slice(0, 5) : []);
    setProdShowInStorefront(p.showInStorefront !== false);
    setProdAvailableForOrdering(p.availableForOrdering !== false);
    setShowLibraryPicker(false);
    setAssistHint(null);
    setError(null);
  };

  const handleCancelEditProduct = () => {
    setEditingProdId(null);
    setProdName('');
    setProdBrand('');
    setProdSku('');
    setProdBarcode('');
    setProdCategory('Grains & Staples');
    setCustomCategoryMode(false);
    setProdUnit('kg');
    setProdCost('');
    setProdSell('');
    setProdOriginalPrice('');
    setProdStock('');
    setProdMin('5');
    setProdDesc('');
    setProdImageUrl('');
    setProdImageSource('placeholder');
    setProdAdditionalImages([]);
    setProdShowInStorefront(true);
    setProdAvailableForOrdering(true);
    setShowLibraryPicker(false);
    setAssistHint(null);
  };

  const uploadProductImageFile = async (file: File): Promise<string> => {
    const allowedMime = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    let lowerType = (file.type || '').toLowerCase();
    if (!lowerType) {
      const extMatch = /\.(jpe?g|png|webp)$/i.exec(file.name || '');
      if (extMatch) {
        const ext = extMatch[1].toLowerCase();
        lowerType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      }
    }
    if (!allowedMime.includes(lowerType)) {
      throw new Error('Only JPEG, PNG, and WebP photos are allowed.');
    }

    let dataUrl: string;
    let uploadMime = lowerType === 'image/jpg' ? 'image/jpeg' : lowerType;
    if (file.size > 1.4 * 1024 * 1024) {
      dataUrl = await compressImageFileToDataUrl(file, 1200, 1.3 * 1024 * 1024);
      uploadMime = 'image/jpeg';
    } else {
      dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read selected image file.'));
        reader.readAsDataURL(file);
      });
    }

    const uploaded = await apiFetchJson<{ url?: string; error?: string }>('/api/storage/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify({
        kind: 'product',
        mimeType: uploadMime,
        fileBase64: dataUrl,
        fileName: file.name,
      }),
    });
    if (!uploaded.url) {
      throw new Error(uploaded.error || 'Image upload failed.');
    }
    return uploaded.url;
  };

  const cleanupRemovedStorageAsset = async (urlToDelete: string) => {
    if (!urlToDelete || (!urlToDelete.startsWith('/api/storage/file/') && !urlToDelete.includes('supabase.co/storage'))) {
      return;
    }
    const savedProd = editingProdId ? snapshot.products.find((p) => p.id === editingProdId) : undefined;
    if (
      savedProd &&
      (savedProd.imageUrl === urlToDelete ||
        (Array.isArray(savedProd.additionalImages) && savedProd.additionalImages.includes(urlToDelete)))
    ) {
      return;
    }
    await apiFetchJson('/api/storage/asset', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify({ url: urlToDelete }),
    }).catch(() => {});
  };

  const handleProductImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setImageUploading(true);
    try {
      const previousUrl = prodImageUrl;
      const url = await uploadProductImageFile(file);
      setProdImageUrl(url);
      setProdImageSource('uploaded');
      setAssistHint(null);
      if (editingProdId) {
        setBrokenImages((prev) => ({ ...prev, [editingProdId]: false }));
      }
      if (previousUrl && previousUrl !== url && !prodAdditionalImages.includes(previousUrl)) {
        void cleanupRemovedStorageAsset(previousUrl);
      }
      setStatusMsg('Product photo uploaded and linked to inventory.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload selected photo.');
    } finally {
      setImageUploading(false);
    }
  };

  const handleRequestAiImageAssist = async () => {
    if (!prodName.trim()) {
      setError('Enter the Product Name first to generate an illustrative preview.');
      return;
    }
    setError(null);
    setAiAssistBusy(true);
    try {
      const res = await apiFetchJson<{
        suggestedImageUrl: string;
        imageSource: ProductImageSource;
        label?: string;
        aiGenerated?: boolean;
        disclaimer?: string;
      }>('/api/products/image-assist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          productName: prodName.trim(),
          category: prodCategory.trim(),
          useAi: true,
        }),
      });
      if (res.suggestedImageUrl) {
        const previousUrl = prodImageUrl;
        setProdImageUrl(res.suggestedImageUrl);
        setProdImageSource(res.imageSource || 'library');
        setAssistHint(
          res.disclaimer ||
            'Illustrative preview selected. Replace with an actual product photo anytime.'
        );
        if (previousUrl && previousUrl !== res.suggestedImageUrl) {
          void cleanupRemovedStorageAsset(previousUrl);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate product preview.');
    } finally {
      setAiAssistBusy(false);
    }
  };

  const handleGalleryImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    const remainingSlots = Math.max(0, 5 - prodAdditionalImages.length);
    if (remainingSlots <= 0) {
      setError('Maximum 5 additional gallery photos allowed per product.');
      return;
    }
    setError(null);
    setGalleryUploading(true);
    try {
      const uploadedUrls: string[] = [];
      for (const file of files.slice(0, remainingSlots)) {
        const url = await uploadProductImageFile(file);
        uploadedUrls.push(url);
      }
      setProdAdditionalImages((prev) => Array.from(new Set([...prev, ...uploadedUrls])).slice(0, 5));
      if (uploadedUrls.length > 0 && (!prodImageUrl.trim() || prodImageSource !== 'uploaded')) {
        setProdImageUrl(uploadedUrls[0]);
        setProdImageSource('uploaded');
        setAssistHint(null);
      }
      if (editingProdId) {
        setBrokenImages((prev) => ({ ...prev, [editingProdId]: false }));
      }
      setStatusMsg(`Uploaded ${uploadedUrls.length} gallery photo(s) and linked to product.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload gallery image.');
    } finally {
      setGalleryUploading(false);
    }
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saveLockRef.current) return;
    setError(null);
    setStatusMsg(null);
    if (!prodName.trim() || prodStock === '') return;
    const sellPriceNum = Number(prodSell) || 0;
    const origPriceNum = prodOriginalPrice.trim() ? Number(prodOriginalPrice) : undefined;
    if (origPriceNum !== undefined && (!Number.isFinite(origPriceNum) || origPriceNum < 0)) {
      setError('Original Price / MRP must be a valid non-negative number.');
      return;
    }
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: prodImageUrl.trim() || undefined,
      imageSource: prodImageUrl.trim() ? prodImageSource : 'placeholder',
      additionalImages: prodAdditionalImages,
    });
    saveLockRef.current = true;
    setBusy(true);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'POST',
        url: '/api/products',
        body: {
          id: editingProdId || undefined,
          name: prodName.trim(),
          brand: prodBrand.trim() || undefined,
          sku: prodSku.trim() || undefined,
          barcode: prodBarcode.trim() || undefined,
          category: prodCategory.trim() || 'General Groceries',
          unit: prodUnit,
          purchasePrice: Number(prodCost) || 0,
          sellingPrice: sellPriceNum,
          originalPrice: origPriceNum,
          availableStock: Number(prodStock),
          minStockLevel: Number(prodMin) || 5,
          description: prodDesc.trim() || undefined,
          imageUrl: resolvedImg.url,
          imageSource: resolvedImg.url ? resolvedImg.source : 'placeholder',
          additionalImages: prodAdditionalImages,
          showInStorefront: prodShowInStorefront,
          availableForOrdering: prodAvailableForOrdering,
          mode: 'set',
        },
        label: `${editingProdId ? 'Update' : 'Add'} product: ${prodName.trim()}`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to save product.');
      }
      if (queuedOffline) {
        setStatusMsg('Saved offline — product update queued and will sync when connected.');
      } else {
        setStatusMsg(
          editingProdId
            ? 'Product updated and synchronized with Mini Store.'
            : 'Product saved and synchronized with Mini Store.'
        );
      }
      handleCancelEditProduct();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save product.');
    } finally {
      saveLockRef.current = false;
      setBusy(false);
    }
  };

  const handleAdjustStock = async (id: string, delta: number) => {
    if (rowLocksRef.current.has(id)) return;
    rowLocksRef.current.add(id);
    setBusyProductId(id);
    setError(null);
    try {
      const { queuedOffline, response } = await apiMutationWithOfflineQueue<{
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>({
        snapshot,
        method: 'PATCH',
        url: `/api/products/${id}/adjust`,
        body: { delta },
        label: `Adjust stock (${delta > 0 ? `+${delta}` : delta})`,
        apiHeaders,
        onSnapshotUpdate,
      });
      if (!queuedOffline && !response?.snapshot) {
        throw new Error(response?.error || 'Failed to adjust stock.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Stock adjustment failed.');
    } finally {
      rowLocksRef.current.delete(id);
      setBusyProductId((curr) => (curr === id ? null : curr));
    }
  };

  const handleToggleProductActive = async (p: ProductRecord) => {
    if (rowLocksRef.current.has(p.id)) return;
    rowLocksRef.current.add(p.id);
    setBusyProductId(p.id);
    setError(null);
    setStatusMsg(null);
    const nextActive = p.isActive === false;
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/products/${p.id}/active`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({ isActive: nextActive }),
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Status update failed.');
      onSnapshotUpdate(json.snapshot);
      setStatusMsg(
        nextActive
          ? `${p.name} restored to active inventory & Mini Store sync.`
          : `${p.name} archived. Order history is preserved and it is hidden from the Mini Store.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update product status.');
    } finally {
      rowLocksRef.current.delete(p.id);
      setBusyProductId((curr) => (curr === p.id ? null : curr));
    }
  };

  const handleDeleteProduct = async (id: string) => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      if (confirmDeleteTimerRef.current !== null) {
        window.clearTimeout(confirmDeleteTimerRef.current);
      }
      confirmDeleteTimerRef.current = window.setTimeout(() => {
        setConfirmDeleteId((curr) => (curr === id ? null : curr));
      }, 4000);
      return;
    }
    if (confirmDeleteTimerRef.current !== null) {
      window.clearTimeout(confirmDeleteTimerRef.current);
      confirmDeleteTimerRef.current = null;
    }
    setConfirmDeleteId(null);
    if (rowLocksRef.current.has(id)) return;
    rowLocksRef.current.add(id);
    setBusyProductId(id);
    setError(null);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/products/${id}`,
        {
          method: 'DELETE',
          headers: { ...apiHeaders },
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Delete failed.');
      onSnapshotUpdate(json.snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete product.');
    } finally {
      rowLocksRef.current.delete(id);
      setBusyProductId((curr) => (curr === id ? null : curr));
    }
  };

  // --- SMART INVENTORY IMPORT HANDLERS ---
  const findExistingMatch = (row: StagedImportRow): ProductRecord | undefined => {
    const normName = row.name.trim().toLowerCase();
    const normBarcode = row.barcode.trim().toLowerCase();
    const normSku = row.sku.trim().toLowerCase();
    return snapshot.products.find((p) => {
      if (normBarcode && p.barcode && p.barcode.trim().toLowerCase() === normBarcode) return true;
      if (normSku && p.sku && p.sku.trim().toLowerCase() === normSku) return true;
      return Boolean(normName) && p.name.trim().toLowerCase() === normName;
    });
  };

  const handleBillFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setImportSummary(null);
    setImportBusy(true);
    try {
      const payload = await fileToScanPayload(file);
      const json = await apiFetchJson<{ parsed?: ParsedBillResult; error?: string }>(
        '/api/products/import/scan-bill',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            ...payload,
            language: snapshot.business.preferredLanguage || 'en',
          }),
        }
      );
      if (!json.parsed || json.parsed.items.length === 0) {
        throw new Error('Could not detect any line items on that bill. Try a sharper photo or enter rows manually.');
      }
      setBillMeta({
        supplierName: json.parsed.supplierName,
        billDate: json.parsed.billDate,
        notes: json.parsed.notes,
      });
      if (json.parsed.supplierName) {
        setImportNote(`Purchase bill from ${json.parsed.supplierName}${json.parsed.billDate ? ` (${json.parsed.billDate})` : ''}`);
      }
      setStagedRows((prev) => [...prev, ...json.parsed!.items.map(toStagedRow)]);
      setStatusMsg(`Extracted ${json.parsed.items.length} item(s) from bill. Review quantities & prices before saving.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bill scan failed.');
    } finally {
      setImportBusy(false);
    }
  };

  const handleToggleBulkVoiceMic = async () => {
    setError(null);
    if (voiceRecording) {
      const session = voiceSessionRef.current;
      voiceSessionRef.current = null;
      setVoiceRecording(false);
      setVoiceAudioLevel(0);
      if (!session) return;
      setImportBusy(true);
      try {
        const res = await session.stop();
        if (res.isSilent) {
          throw new Error('Audio appeared silent. Speak clearly into your microphone and retry.');
        }
        const trans = await apiFetchJson<{ transcript?: string }>('/api/voice/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            audioBase64: res.audioBase64,
            mimeType: res.mimeType,
            language: snapshot.business.preferredLanguage || 'en',
          }),
        });
        if (!trans.transcript?.trim()) {
          throw new Error('Could not hear clear speech. Please retry or type your list.');
        }
        setVoiceBulkText((prev) => (prev.trim() ? `${prev.trim()}, ${trans.transcript!.trim()}` : trans.transcript!.trim()));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Voice transcription failed.');
      } finally {
        setImportBusy(false);
      }
      return;
    }

    try {
      const session = new AudioCaptureSession();
      voiceSessionRef.current = session;
      await session.start((rms) => setVoiceAudioLevel(Math.min(100, Math.round(rms * 420))));
      setVoiceRecording(true);
    } catch (err) {
      voiceSessionRef.current = null;
      const mapped = mapMicError(err);
      setError(mapped.message);
    }
  };

  const handleParseVoiceInventory = async () => {
    if (!voiceBulkText.trim()) {
      setError('Speak or type the products you want to add.');
      return;
    }
    setError(null);
    setImportSummary(null);
    setImportBusy(true);
    try {
      const json = await apiFetchJson<{ items?: BulkProductImportRow[]; error?: string }>(
        '/api/products/import/voice-parse',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            transcript: voiceBulkText.trim(),
            language: snapshot.business.preferredLanguage || 'en',
          }),
        }
      );
      if (!json.items || json.items.length === 0) {
        throw new Error('No product items could be parsed from that phrase.');
      }
      setStagedRows((prev) => [...prev, ...json.items!.map(toStagedRow)]);
      setStatusMsg(`Parsed ${json.items.length} item(s) from voice list into the preview grid.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to extract products from voice text.');
    } finally {
      setImportBusy(false);
    }
  };

  const handleSpreadsheetUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setImportSummary(null);
    try {
      const [buffer, XLSX] = await Promise.all([file.arrayBuffer(), import('xlsx')]);
      const workbook = XLSX.read(buffer, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      if (!firstSheetName) throw new Error('The uploaded spreadsheet contains no sheets.');
      const sheet = workbook.Sheets[firstSheetName];
      const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
      if (matrix.length < 2) {
        throw new Error('Spreadsheet must include a header row and at least one product data row.');
      }
      const headers = (matrix[0] || []).map((cell, idx) => String(cell || `Column ${idx + 1}`).trim());
      const dataRows = matrix
        .slice(1)
        .filter((row) => Array.isArray(row) && row.some((c) => String(c ?? '').trim() !== ''))
        .map((row) => headers.map((_, idx) => String(row[idx] ?? '').trim()));

      if (dataRows.length === 0) {
        throw new Error('No non-empty product rows found below the header.');
      }

      setSheetFileName(file.name);
      setSheetHeaders(headers);
      setSheetRawRows(dataRows);
      setSheetMap({
        name: guessColumnIndex(headers, [/product|item|name|title/i]),
        brand: guessColumnIndex(headers, [/brand|company|make/i]),
        sku: guessColumnIndex(headers, [/sku|code|item.?code/i]),
        barcode: guessColumnIndex(headers, [/barcode|ean|upc|gtin/i]),
        category: guessColumnIndex(headers, [/cat|group|type/i]),
        unit: guessColumnIndex(headers, [/unit|uom|pack/i]),
        quantity: guessColumnIndex(headers, [/qty|quantity|stock|count|units/i]),
        purchasePrice: guessColumnIndex(headers, [/cost|buy|purchase|cp/i]),
        sellingPrice: guessColumnIndex(headers, [/sell|mrp|rate|price|sp/i]),
        minStockLevel: guessColumnIndex(headers, [/min|reorder|alert/i]),
      });
      setStatusMsg(`Loaded ${dataRows.length} rows from "${file.name}". Verify column mapping and click Load Rows.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read CSV / Excel file.');
    }
  };

  const handleApplySpreadsheetMapping = () => {
    setError(null);
    if (sheetMap.name < 0) {
      setError('Map the "Product Name" column first.');
      return;
    }
    const mapped = sheetRawRows.map((cols) => {
      const getVal = (idx: number) => (idx >= 0 ? (cols[idx] || '').trim() : '');
      const numVal = (idx: number, fallback: number) => {
        if (idx < 0) return fallback;
        const cleaned = (cols[idx] || '').replace(/[₹,\s]/g, '');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : NaN;
      };
      const qtyNum = sheetMap.quantity >= 0 ? numVal(sheetMap.quantity, 0) : 1;
      const buyNum = numVal(sheetMap.purchasePrice, 0);
      const sellNum = numVal(sheetMap.sellingPrice, 0);
      const minNum = numVal(sheetMap.minStockLevel, 5);
      const warnings: string[] = [];
      const name = getVal(sheetMap.name);
      if (!name) warnings.push('Missing product name');
      if (!Number.isFinite(qtyNum) || qtyNum < 0) warnings.push('Invalid quantity');

      return {
        rowKey: makeRowKey('xl'),
        name,
        brand: getVal(sheetMap.brand),
        sku: getVal(sheetMap.sku),
        barcode: getVal(sheetMap.barcode),
        category: getVal(sheetMap.category) || 'General Groceries',
        unit: getVal(sheetMap.unit) || 'pcs',
        quantity: Number.isFinite(qtyNum) ? String(qtyNum) : '0',
        purchasePrice: Number.isFinite(buyNum) ? String(buyNum) : '0',
        sellingPrice: Number.isFinite(sellNum) ? String(sellNum) : '0',
        minStockLevel: Number.isFinite(minNum) ? String(minNum) : '5',
        warning: warnings.length > 0 ? warnings.join(' · ') : undefined,
      } satisfies StagedImportRow;
    });
    setStagedRows((prev) => [...prev, ...mapped]);
    setImportNote((prev) => prev || `Imported from ${sheetFileName}`);
    setStatusMsg(`Added ${mapped.length} row(s) from ${sheetFileName} to the preview grid.`);
  };

  const lookupBarcode = async (rawCode: string) => {
    const code = rawCode.trim();
    if (!code) return;
    setError(null);
    setBarcodeMatchNote(null);
    setImportBusy(true);
    try {
      const json = await apiFetchJson<{
        foundInCatalog: boolean;
        product?: ProductRecord;
        externalMatch?: { name: string; brand?: string; category?: string; barcode?: string; unit?: string } | null;
      }>(`/api/products/barcode/${encodeURIComponent(code)}`, {
        headers: { ...apiHeaders },
      });

      if (json.foundInCatalog && json.product) {
        const p = json.product;
        setBarcodeMatchNote(
          `Found in your catalog: "${p.name}" (${p.availableStock} ${p.unit} in stock). Added a restock row to preview below.`
        );
        setStagedRows((prev) => [
          ...prev,
          toStagedRow({
            name: p.name,
            brand: p.brand,
            sku: p.sku,
            barcode: p.barcode || code,
            category: p.category,
            unit: p.unit,
            purchasePrice: p.purchasePrice,
            sellingPrice: p.sellingPrice,
            quantity: 1,
            minStockLevel: p.minStockLevel,
          }),
        ]);
      } else if (json.externalMatch) {
        const m = json.externalMatch;
        setBarcodeMatchNote(`Matched barcode ${code}: "${m.name}". Added to preview — enter purchase & selling price.`);
        setStagedRows((prev) => [
          ...prev,
          toStagedRow({
            name: m.name,
            brand: m.brand,
            barcode: code,
            category: m.category || 'Packaged Goods',
            unit: m.unit || 'pkt',
            quantity: 1,
            purchasePrice: 0,
            sellingPrice: 0,
            minStockLevel: 5,
          }),
        ]);
      } else {
        setBarcodeMatchNote(`Barcode ${code} is not in catalog yet. Added blank row with barcode pre-filled.`);
        setStagedRows((prev) => [
          ...prev,
          {
            rowKey: makeRowKey('bc'),
            name: '',
            brand: '',
            sku: '',
            barcode: code,
            category: 'Packaged Goods',
            unit: 'pkt',
            quantity: '1',
            purchasePrice: '0',
            sellingPrice: '0',
            minStockLevel: '5',
            warning: 'Enter product name & price',
          },
        ]);
      }
      setManualBarcode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Barcode lookup failed.');
    } finally {
      setImportBusy(false);
    }
  };

  const handleStartCameraBarcodeScan = async () => {
    if (!barcodeSupported) {
      setError('Camera barcode detection is unavailable in this browser. Type or paste barcode manually.');
      return;
    }
    setError(null);
    setBarcodeMatchNote(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      scannerStreamRef.current = stream;
      setScannerActive(true);
      window.setTimeout(async () => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => {});

        const DetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts?: { formats?: string[] }) => BrowserBarcodeDetector;
          }
        ).BarcodeDetector;
        if (!DetectorCtor) {
          stopBarcodeScanner();
          return;
        }
        const detector = new DetectorCtor({
          formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'],
        });

        const tick = async () => {
          if (!scannerStreamRef.current || !videoRef.current) return;
          try {
            if (videoRef.current.readyState >= 2) {
              const hits = await detector.detect(videoRef.current);
              const firstCode = hits.find((h) => h.rawValue)?.rawValue;
              if (firstCode) {
                stopBarcodeScanner();
                void lookupBarcode(firstCode);
                return;
              }
            }
          } catch {
            // Keep scanning frame
          }
          scannerRafRef.current = window.requestAnimationFrame(() => {
            void tick();
          });
        };
        scannerRafRef.current = window.requestAnimationFrame(() => {
          void tick();
        });
      }, 60);
    } catch (err) {
      stopBarcodeScanner();
      setError(err instanceof Error ? err.message : 'Unable to start camera for barcode scanning.');
    }
  };

  const handleAddQuickRows = (count: number) => {
    const blanks: StagedImportRow[] = Array.from({ length: count }, () => ({
      rowKey: makeRowKey('quick'),
      name: '',
      brand: '',
      sku: '',
      barcode: '',
      category: 'General Groceries',
      unit: 'pcs',
      quantity: '1',
      purchasePrice: '0',
      sellingPrice: '0',
      minStockLevel: '5',
    }));
    setStagedRows((prev) => [...prev, ...blanks]);
  };

  const updateStagedRow = (rowKey: string, patch: Partial<StagedImportRow>) => {
    setStagedRows((prev) =>
      prev.map((row) => {
        if (row.rowKey !== rowKey) return row;
        const next = { ...row, ...patch };
        const qty = Number(next.quantity);
        const warnings: string[] = [];
        if (!next.name.trim()) warnings.push('Missing product name');
        if (!Number.isFinite(qty) || qty < 0) warnings.push('Invalid qty');
        next.warning = warnings.length > 0 ? warnings.join(' · ') : undefined;
        return next;
      })
    );
  };

  const handleCommitBulkImport = async () => {
    if (importLockRef.current) return;
    setError(null);
    setImportSummary(null);
    if (stagedRows.length === 0) return;

    const payloadRows: BulkProductImportRow[] = stagedRows.map((r) => ({
      name: r.name.trim(),
      brand: r.brand.trim() || undefined,
      sku: r.sku.trim() || undefined,
      barcode: r.barcode.trim() || undefined,
      category: r.category.trim() || 'General Groceries',
      unit: r.unit.trim() || 'pcs',
      quantity: Number(r.quantity),
      purchasePrice: Number(r.purchasePrice) || 0,
      sellingPrice: Number(r.sellingPrice) || 0,
      minStockLevel: Number(r.minStockLevel) || 5,
    }));

    importLockRef.current = true;
    setImportBusy(true);
    try {
      const json = await apiFetchJson<{
        result?: BulkImportResult;
        snapshot?: BusinessWorkspaceSnapshot;
        error?: string;
      }>('/api/products/bulk-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({
          rows: payloadRows,
          duplicateMode,
          note: importNote.trim() || 'Smart bulk inventory import',
        }),
      });
      if (!json.snapshot || !json.result) {
        throw new Error(json.error || 'Bulk inventory import failed.');
      }
      onSnapshotUpdate(json.snapshot);
      setImportSummary(json.result);

      if (json.result.errors.length === 0) {
        setStagedRows([]);
        setImportNote('');
        setBillMeta(null);
      } else {
        const failedIdxSet = new Set(json.result.errors.map((er) => er.rowIndex));
        setStagedRows((prev) => prev.filter((_, idx) => failedIdxSet.has(idx + 1)));
      }
      setStatusMsg(
        `Bulk import finished: ${json.result.importedCount} added, ${json.result.updatedCount} updated, ${json.result.skippedCount} skipped.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to commit bulk import.');
    } finally {
      importLockRef.current = false;
      setImportBusy(false);
    }
  };

  const handleRecordReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (returnLockRef.current) return;
    setError(null);
    setStatusMsg(null);
    if (!selectedSale || !selectedItem) {
      setError('Select a completed invoice and line item to process a return.');
      return;
    }
    returnLockRef.current = true;
    setBusy(true);
    try {
      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot; error?: string }>(
        `/api/sales/${selectedSale.id}/return`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...apiHeaders },
          body: JSON.stringify({
            saleItemId: selectedItem.id,
            returnedQuantity: Number(retQty),
            refundMode: retRefundMode,
            reason: retReason.trim(),
          }),
        }
      );
      if (!json.snapshot) throw new Error(json.error || 'Return failed.');
      onSnapshotUpdate(json.snapshot);
      setStatusMsg('Sales return recorded, inventory restored, and ledger updated.');
      setRetReason('');
      setRetQty('1');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record sales return.');
    } finally {
      returnLockRef.current = false;
      setBusy(false);
    }
  };

  if (mode === 'inventory') {

    const handleDownloadInventoryPdf = () => {
      const stockCostValue = snapshot.products.reduce(
        (acc, p) => acc + Math.max(0, p.availableStock) * Math.max(0, p.purchasePrice),
        0
      );
      const stockRetailValue = snapshot.products.reduce(
        (acc, p) => acc + Math.max(0, p.availableStock) * Math.max(0, p.sellingPrice),
        0
      );
      downloadStructuredReportPdf({
        title: 'Inventory Stock Report',
        subtitle: `${snapshot.business.name} · Showing ${visibleProducts.length} SKU(s)`,
        business: snapshot.business,
        summaryCards: [
          { label: 'Total Products', value: String(snapshot.products.length) },
          { label: 'Low Stock Alerts', value: String(snapshot.lowStockProducts.length) },
          { label: 'Est. Cost Value', value: `₹${Math.round(stockCostValue).toLocaleString('en-IN')}` },
          { label: 'Est. Retail Value', value: `₹${Math.round(stockRetailValue).toLocaleString('en-IN')}` },
        ],
        columns: [
          { label: 'Product / Brand', widthFraction: 2.0 },
          { label: 'Category', widthFraction: 1.2 },
          { label: 'SKU / Barcode', widthFraction: 1.1 },
          { label: 'Buy ₹', align: 'right', widthFraction: 0.8 },
          { label: 'Sell ₹', align: 'right', widthFraction: 0.8 },
          { label: 'Stock', align: 'right', widthFraction: 1.0 },
        ],
        rows: visibleProducts.map((p) => [
          p.brand ? `${p.name} (${p.brand})` : p.name,
          p.category,
          p.sku || p.barcode || '—',
          `₹${p.purchasePrice}`,
          `₹${p.sellingPrice}`,
          `${p.availableStock} ${p.unit}`,
        ]),
        filename: `InventoryReport_${new Date().toISOString().slice(0, 10)}.pdf`,
      });
    };

    return (
      <div className="space-y-6">
        {error && (
          <div className="no-print p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
        )}
        {statusMsg && (
          <div className="no-print p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">{statusMsg}</div>
        )}

        {/* Smart Inventory Import Launcher & Workspace */}
        <div className="no-print vv-surface-3d rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-stone-900 flex items-center gap-2">
                <ScanLine className="w-4 h-4 text-orange-600" />
                <span>Smart Bulk Inventory Import</span>
              </h2>
              <p className="text-xs text-stone-500">
                Scan wholesale purchase bills, speak multiple items, upload CSV/Excel sheets, scan barcodes, or rapid-type rows.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSmartImport((v) => !v)}
              className="px-4 py-2 text-xs font-semibold rounded-xl text-white vv-amber-glow"
            >
              {showSmartImport ? 'Hide Smart Import' : 'Open Smart Import'}
            </button>
          </div>

          {showSmartImport && (
            <div className="space-y-4 pt-3 border-t border-amber-200/70">
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: 'bill', label: 'Scan Purchase Bill', icon: Camera },
                    { id: 'voice', label: 'Voice Bulk Entry', icon: Mic },
                    { id: 'spreadsheet', label: 'CSV / Excel', icon: FileSpreadsheet },
                    { id: 'barcode', label: 'Barcode Scan / Lookup', icon: Barcode },
                    { id: 'quick', label: 'Quick Add Rows', icon: Table2 },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const active = importTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setImportTab(tab.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-xl border ${
                        active
                          ? 'bg-orange-600 text-white border-orange-600'
                          : 'bg-[#FFFDF5] text-[#4A321F] border-amber-300/80 hover:bg-amber-100/70'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              {importTab === 'bill' && (
                <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3 text-xs">
                  <div className="font-semibold text-stone-800">
                    Upload or photograph a distributor / wholesale purchase invoice (JPG, PNG, or PDF)
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex items-center gap-2 px-4 py-2.5 bg-white border border-amber-300 rounded-xl font-semibold text-[#291D14] cursor-pointer hover:bg-amber-100/60">
                      <Upload className="w-4 h-4 text-orange-600" />
                      <span>Choose Bill Photo / PDF</span>
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        onChange={handleBillFileUpload}
                        disabled={importBusy}
                        className="hidden"
                      />
                    </label>
                    <label className="inline-flex items-center gap-2 px-4 py-2.5 bg-white border border-amber-300 rounded-xl font-semibold text-[#291D14] cursor-pointer hover:bg-amber-100/60">
                      <Camera className="w-4 h-4 text-orange-600" />
                      <span>Capture Bill Camera</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={handleBillFileUpload}
                        disabled={importBusy}
                        className="hidden"
                      />
                    </label>
                    {importBusy && (
                      <span className="inline-flex items-center gap-1.5 text-orange-700 font-semibold">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Reading bill with Gemini Vision...</span>
                      </span>
                    )}
                  </div>
                  {billMeta && (
                    <div className="text-[11px] text-stone-600">
                      Extracted Bill Info: <strong>{billMeta.supplierName || 'Supplier not detected'}</strong>
                      {billMeta.billDate ? ` · Date: ${billMeta.billDate}` : ''}
                      {billMeta.notes ? ` · ${billMeta.notes}` : ''}
                    </div>
                  )}
                </div>
              )}

              {importTab === 'voice' && (
                <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3 text-xs">
                  <div className="font-semibold text-stone-800">
                    Speak or type multiple stock additions at once (English, Hindi, or Hinglish)
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => void handleToggleBulkVoiceMic()}
                      disabled={importBusy}
                      className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl font-semibold ${
                        voiceRecording ? 'bg-red-600 text-white' : 'vv-amber-glow text-white'
                      }`}
                    >
                      {voiceRecording ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                      <span>{voiceRecording ? 'Stop Mic & Transcribe' : 'Record Voice Stock List'}</span>
                    </button>
                    {voiceRecording && (
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-red-700 font-semibold">Listening...</span>
                        <div className="w-24 h-2 bg-amber-200 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-orange-600 transition-all"
                            style={{ width: `${Math.max(10, voiceAudioLevel)}%` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                  <textarea
                    rows={2}
                    value={voiceBulkText}
                    onChange={(e) => setVoiceBulkText(e.target.value)}
                    placeholder="e.g., 20 kg Basmati Rice at 75 buy 95 sell, 15 litre Fortune Sunflower Oil at 125 buy 145 sell, 30 Maggi packets"
                    className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300 rounded-xl"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={importBusy || !voiceBulkText.trim()}
                      onClick={() => void handleParseVoiceInventory()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
                    >
                      {importBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>Extract Items to Preview Grid</span>
                    </button>
                  </div>
                </div>
              )}

              {importTab === 'spreadsheet' && (
                <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-stone-800">Upload CSV, XLS, or XLSX stock spreadsheet</div>
                      <div className="text-[11px] text-stone-500">
                        Parsed locally with SheetJS (`xlsx`), with interactive column mapping before commit.
                      </div>
                    </div>
                    <label className="inline-flex items-center gap-2 px-4 py-2.5 bg-white border border-amber-300 rounded-xl font-semibold text-[#291D14] cursor-pointer hover:bg-amber-100/60">
                      <Upload className="w-4 h-4 text-orange-600" />
                      <span>Select CSV / Excel File</span>
                      <input
                        type="file"
                        accept=".csv,.xlsx,.xls"
                        onChange={handleSpreadsheetUpload}
                        className="hidden"
                      />
                    </label>
                  </div>

                  {sheetHeaders.length > 0 && (
                    <div className="space-y-3 pt-2 border-t border-amber-200/70">
                      <div className="text-[11px] font-semibold text-stone-700">
                        Map Columns from {sheetFileName} ({sheetRawRows.length} rows detected):
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                        {(
                          [
                            ['name', 'Product Name *'],
                            ['quantity', 'Quantity *'],
                            ['purchasePrice', 'Buy Cost (₹)'],
                            ['sellingPrice', 'Sell Price (₹)'],
                            ['unit', 'Unit'],
                            ['category', 'Category'],
                            ['brand', 'Brand'],
                            ['sku', 'SKU'],
                            ['barcode', 'Barcode'],
                            ['minStockLevel', 'Min Stock'],
                          ] as Array<[keyof SpreadsheetMapping, string]>
                        ).map(([fieldKey, label]) => (
                          <div key={fieldKey}>
                            <label className="block text-[10px] font-medium text-stone-600 mb-0.5">{label}</label>
                            <select
                              value={sheetMap[fieldKey]}
                              onChange={(e) =>
                                setSheetMap((prev) => ({ ...prev, [fieldKey]: Number(e.target.value) }))
                              }
                              className="w-full px-2 py-1.5 text-xs bg-white border border-amber-300 rounded-lg"
                            >
                              <option value={-1}>-- Ignore --</option>
                              {sheetHeaders.map((h, idx) => (
                                <option key={`${fieldKey}_${idx}`} value={idx}>
                                  {h}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleApplySpreadsheetMapping}
                          className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
                        >
                          Load Mapped Rows into Preview
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {importTab === 'barcode' && (
                <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={manualBarcode}
                      onChange={(e) => setManualBarcode(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void lookupBarcode(manualBarcode);
                        }
                      }}
                      placeholder="Scan with USB scanner or type EAN / UPC barcode..."
                      className="flex-1 min-w-[200px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300 rounded-xl font-mono"
                    />
                    <button
                      type="button"
                      disabled={importBusy || !manualBarcode.trim()}
                      onClick={() => void lookupBarcode(manualBarcode)}
                      className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
                    >
                      Lookup Barcode
                    </button>
                    {barcodeSupported && (
                      <button
                        type="button"
                        onClick={() =>
                          scannerActive ? stopBarcodeScanner() : void handleStartCameraBarcodeScan()
                        }
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-white border border-amber-300 text-[#291D14] rounded-xl"
                      >
                        <Camera className="w-3.5 h-3.5 text-orange-600" />
                        <span>{scannerActive ? 'Stop Camera' : 'Camera Scan'}</span>
                      </button>
                    )}
                  </div>
                  {!barcodeSupported && (
                    <div className="text-[11px] text-stone-600">
                      Live camera BarcodeDetector API is not available in this browser — enter or USB-scan any barcode above to look it up.
                    </div>
                  )}
                  {scannerActive && (
                    <div className="max-w-sm rounded-xl overflow-hidden border border-amber-400 bg-black">
                      <video ref={videoRef} playsInline muted className="w-full h-48 object-cover" />
                    </div>
                  )}
                  {barcodeMatchNote && (
                    <div className="p-2.5 bg-white border border-amber-300 rounded-lg text-xs text-stone-800">
                      {barcodeMatchNote}
                    </div>
                  )}
                </div>
              )}

              {importTab === 'quick' && (
                <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-stone-800">
                    Append blank rows directly to the staging grid below for fast multi-item entry.
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleAddQuickRows(1)}
                      className="px-3 py-1.5 font-semibold bg-white border border-amber-300 rounded-xl"
                    >
                      +1 Row
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddQuickRows(5)}
                      className="px-3 py-1.5 font-semibold text-white vv-amber-glow rounded-xl"
                    >
                      +5 Rows
                    </button>
                  </div>
                </div>
              )}

              {importSummary && (
                <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs space-y-1">
                  <div className="font-bold text-stone-900 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-orange-600" />
                    <span>
                      Import Result: {importSummary.importedCount} new · {importSummary.updatedCount} updated ·{' '}
                      {importSummary.skippedCount} skipped
                    </span>
                  </div>
                  {importSummary.errors.length > 0 && (
                    <ul className="list-disc pl-5 text-red-700 space-y-0.5">
                      {importSummary.errors.map((er, i) => (
                        <li key={i}>
                          Row {er.rowIndex + 1} ({er.name || 'Unnamed'}): {er.error}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {stagedRows.length > 0 && (
                <div className="space-y-3 pt-2 border-t border-amber-200/70">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-stone-900">
                      Staged Import Preview ({stagedRows.length} rows)
                    </h3>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <select
                        value={duplicateMode}
                        onChange={(e) =>
                          setDuplicateMode(e.target.value as 'add_stock' | 'replace_stock' | 'skip')
                        }
                        className="px-2.5 py-1.5 bg-[#FFFDF5] border border-amber-300 rounded-xl"
                      >
                        <option value="add_stock">Existing match: Add to stock</option>
                        <option value="replace_stock">Existing match: Replace stock</option>
                        <option value="skip">Existing match: Skip row</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => setStagedRows([])}
                        className="px-3 py-1.5 font-semibold text-stone-600 bg-stone-100 rounded-xl"
                      >
                        Clear All
                      </button>
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-80 border border-amber-200 rounded-xl bg-[#FFFDF5]">
                    <table className="w-full text-left text-[11px]">
                      <thead className="bg-amber-50/80 border-b border-amber-200 text-stone-600">
                        <tr>
                          <th className="p-2 font-semibold">Product Name *</th>
                          <th className="p-2 font-semibold">Brand</th>
                          <th className="p-2 font-semibold">Barcode / SKU</th>
                          <th className="p-2 font-semibold">Category</th>
                          <th className="p-2 font-semibold">Unit</th>
                          <th className="p-2 font-semibold">Qty *</th>
                          <th className="p-2 font-semibold">Buy ₹</th>
                          <th className="p-2 font-semibold">Sell ₹</th>
                          <th className="p-2 font-semibold">Status</th>
                          <th className="p-2 text-right font-semibold">Del</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-amber-100">
                        {stagedRows.map((row) => {
                          const existing = findExistingMatch(row);
                          return (
                            <tr key={row.rowKey}>
                              <td className="p-1.5 min-w-[140px]">
                                <input
                                  type="text"
                                  value={row.name}
                                  onChange={(e) => updateStagedRow(row.rowKey, { name: e.target.value })}
                                  placeholder="Product name"
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded"
                                />
                              </td>
                              <td className="p-1.5 min-w-[90px]">
                                <input
                                  type="text"
                                  value={row.brand}
                                  onChange={(e) => updateStagedRow(row.rowKey, { brand: e.target.value })}
                                  placeholder="Brand"
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded"
                                />
                              </td>
                              <td className="p-1.5 min-w-[100px]">
                                <input
                                  type="text"
                                  value={row.barcode || row.sku}
                                  onChange={(e) =>
                                    updateStagedRow(row.rowKey, { barcode: e.target.value })
                                  }
                                  placeholder="Barcode"
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded font-mono"
                                />
                              </td>
                              <td className="p-1.5 min-w-[110px]">
                                <input
                                  type="text"
                                  value={row.category}
                                  onChange={(e) => updateStagedRow(row.rowKey, { category: e.target.value })}
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded"
                                />
                              </td>
                              <td className="p-1.5 w-16">
                                <input
                                  type="text"
                                  value={row.unit}
                                  onChange={(e) => updateStagedRow(row.rowKey, { unit: e.target.value })}
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded"
                                />
                              </td>
                              <td className="p-1.5 w-20">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={row.quantity}
                                  onChange={(e) => updateStagedRow(row.rowKey, { quantity: e.target.value })}
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded font-mono"
                                />
                              </td>
                              <td className="p-1.5 w-20">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={row.purchasePrice}
                                  onChange={(e) => updateStagedRow(row.rowKey, { purchasePrice: e.target.value })}
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded font-mono"
                                />
                              </td>
                              <td className="p-1.5 w-20">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={row.sellingPrice}
                                  onChange={(e) => updateStagedRow(row.rowKey, { sellingPrice: e.target.value })}
                                  className="w-full px-2 py-1 bg-white border border-amber-200 rounded font-mono"
                                />
                              </td>
                              <td className="p-1.5 min-w-[110px]">
                                {row.warning ? (
                                  <span className="inline-flex items-center gap-1 text-red-700 font-semibold">
                                    <AlertTriangle className="w-3 h-3" />
                                    <span>{row.warning}</span>
                                  </span>
                                ) : existing ? (
                                  <span className="text-orange-700 font-semibold">
                                    Matches catalog ({existing.availableStock} {existing.unit})
                                  </span>
                                ) : (
                                  <span className="text-emerald-700 font-semibold">New item</span>
                                )}
                              </td>
                              <td className="p-1.5 text-right">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setStagedRows((prev) => prev.filter((x) => x.rowKey !== row.rowKey))
                                  }
                                  className="p-1 text-red-600 hover:bg-red-50 rounded"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <input
                      type="text"
                      value={importNote}
                      onChange={(e) => setImportNote(e.target.value)}
                      placeholder="Stock movement note (e.g., Supplier invoice #408)..."
                      className="flex-1 min-w-[200px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300 rounded-xl"
                    />
                    <button
                      type="button"
                      disabled={importBusy}
                      onClick={() => void handleCommitBulkImport()}
                      className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-60"
                    >
                      {importBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>Commit {stagedRows.length} Row(s) to Inventory</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <form onSubmit={handleSaveProduct} className="no-print vv-surface-3d rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-amber-200/60 pb-3">
            <div className="flex items-center gap-2">
              <Package className="w-5 h-5 text-orange-600" />
              <h2 className="text-lg font-bold text-stone-900">
                {editingProdId ? 'Edit Inventory Product' : 'Add / Update Inventory Product'}
              </h2>
            </div>
            {editingProdId && (
              <button
                type="button"
                onClick={handleCancelEditProduct}
                className="inline-flex items-center gap-1 text-xs font-semibold text-stone-600 hover:text-stone-900"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cancel Edit</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-8 gap-3">
            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-700 mb-1">Product Name *</label>
              <input
                type="text"
                required
                value={prodName}
                onChange={(e) => setProdName(e.target.value)}
                placeholder="Basmati Rice"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-700 mb-1">Category</label>
              <div className="flex gap-1.5">
                <select
                  value={customCategoryMode ? '__custom__' : prodCategory}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomCategoryMode(true);
                    } else {
                      setCustomCategoryMode(false);
                      setProdCategory(e.target.value);
                    }
                  }}
                  className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                >
                  {PRODUCT_CATEGORY_PRESETS.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                  <option value="__custom__">Custom Category...</option>
                </select>
                {customCategoryMode && (
                  <input
                    type="text"
                    value={prodCategory}
                    onChange={(e) => setProdCategory(e.target.value)}
                    placeholder="Enter category"
                    className="w-full px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                  />
                )}
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Unit</label>
              <select
                value={prodUnit}
                onChange={(e) => setProdUnit(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                {PRODUCT_UNIT_OPTIONS.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Buy Cost (₹)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={prodCost}
                onChange={(e) => setProdCost(e.target.value)}
                placeholder="65"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Sell Price (₹) *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                required
                value={prodSell}
                onChange={(e) => setProdSell(e.target.value)}
                placeholder="85"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">MRP / Strike (₹)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={prodOriginalPrice}
                onChange={(e) => setProdOriginalPrice(e.target.value)}
                placeholder="99"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-8 gap-3 pt-1">
            <div className="lg:col-span-2">
              <label className="block text-xs font-medium text-stone-700 mb-1">Stock Qty &amp; Min Level *</label>
              <div className="flex gap-1.5">
                <input
                  type="number"
                  required
                  min="0"
                  step="0.01"
                  value={prodStock}
                  onChange={(e) => setProdStock(e.target.value)}
                  placeholder="Qty"
                  className="w-1/2 px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={prodMin}
                  onChange={(e) => setProdMin(e.target.value)}
                  placeholder="Min"
                  className="w-1/2 px-2.5 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Brand (Optional)</label>
              <input
                type="text"
                value={prodBrand}
                onChange={(e) => setProdBrand(e.target.value)}
                placeholder="India Gate"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">SKU (Optional)</label>
              <input
                type="text"
                value={prodSku}
                onChange={(e) => setProdSku(e.target.value)}
                placeholder="RICE-01"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Barcode (Optional)</label>
              <input
                type="text"
                value={prodBarcode}
                onChange={(e) => setProdBarcode(e.target.value)}
                placeholder="8901234567890"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div className="lg:col-span-3">
              <label className="block text-xs font-medium text-stone-700 mb-1">Storefront Description (Optional)</label>
              <input
                type="text"
                value={prodDesc}
                onChange={(e) => setProdDesc(e.target.value)}
                placeholder="e.g., Aged 1kg pack · Extra long grain"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-1 items-start">
            <div className="lg:col-span-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs font-medium text-stone-700">
                  Primary Product Photo or Store Illustration
                </label>
                {prodImageUrl && (
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-amber-100 text-[#9A3412]">
                    {prodImageSource === 'uploaded'
                      ? 'Uploaded / Custom'
                      : prodImageSource === 'ai_illustration'
                        ? 'AI Illustrative Preview'
                        : 'Store Library Illustration'}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 px-3 py-2 bg-amber-100 hover:bg-amber-200 text-amber-950 text-xs font-semibold rounded-xl cursor-pointer whitespace-nowrap shrink-0">
                  {imageUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImagePlus className="w-3.5 h-3.5" />}
                  <span>{imageUploading ? 'Uploading...' : 'Upload Photo'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleProductImageUpload}
                    disabled={imageUploading}
                    className="hidden"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => setShowLibraryPicker((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 hover:bg-amber-50 text-[#291D14] text-xs font-semibold rounded-xl whitespace-nowrap shrink-0"
                >
                  <Package className="w-3.5 h-3.5 text-orange-600" />
                  <span>{showLibraryPicker ? 'Hide Library' : 'Library (16)'}</span>
                </button>
                <button
                  type="button"
                  disabled={aiAssistBusy}
                  onClick={() => void handleRequestAiImageAssist()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 hover:bg-amber-50 text-[#9A3412] text-xs font-semibold rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
                  title="Optional illustrative preview when no product photo is handy"
                >
                  {aiAssistBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-orange-600" />}
                  <span>{aiAssistBusy ? 'Generating...' : 'AI Preview'}</span>
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={prodImageUrl}
                  onChange={(e) => {
                    const val = e.target.value;
                    setProdImageUrl(val);
                    if (!val.trim()) setProdImageSource('placeholder');
                    else if (val.trim().startsWith('/product-library/')) setProdImageSource('library');
                    else setProdImageSource('uploaded');
                  }}
                  placeholder="https://... or select photo / store illustration"
                  className="flex-1 min-w-[150px] px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
                />
                {isSafeImageSrc(prodImageUrl) && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <img
                      src={resolveApiAssetUrl(prodImageUrl)}
                      alt="Product preview"
                      referrerPolicy="no-referrer"
                      className="w-10 h-10 rounded-lg object-cover border border-amber-300 bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const oldUrl = prodImageUrl;
                        setProdImageUrl('');
                        setProdImageSource('placeholder');
                        setAssistHint(null);
                        void cleanupRemovedStorageAsset(oldUrl);
                      }}
                      className="p-1.5 text-stone-500 hover:text-red-600 rounded-lg"
                      title="Remove image"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {suggestedLibraryItem && !prodImageUrl && (
                <div className="p-2.5 bg-amber-50/90 border border-amber-300/70 rounded-xl flex items-center justify-between gap-2.5 text-xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img
                      src={suggestedLibraryItem.imageUrl}
                      alt={suggestedLibraryItem.label}
                      className="w-9 h-9 rounded-lg border border-amber-200 bg-white shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="font-semibold text-[#291D14] truncate">
                        Suggested: {suggestedLibraryItem.label}
                      </div>
                      <div className="text-[10px] text-[#6E4E37]">Illustrative store graphic · Free &amp; offline-safe</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setProdImageUrl(suggestedLibraryItem.imageUrl);
                      setProdImageSource('library');
                      setAssistHint('Illustrative library graphic attached. Upload an actual shop photo anytime.');
                    }}
                    className="px-2.5 py-1.5 text-[11px] font-semibold vv-amber-glow text-white rounded-lg whitespace-nowrap shrink-0"
                  >
                    Use Suggested
                  </button>
                </div>
              )}

              {assistHint && (
                <div className="text-[11px] text-[#6E4E37] bg-amber-50/70 border border-amber-200/80 rounded-lg px-2.5 py-1.5">
                  {assistHint}
                </div>
              )}

              {showLibraryPicker && (
                <div className="p-3 bg-[#FFFDF5] border border-amber-300 rounded-xl space-y-2">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-[#7C2D12]">
                    <span>Select Store Product Illustration ({PRODUCT_IMAGE_LIBRARY.length})</span>
                    <button
                      type="button"
                      onClick={() => setShowLibraryPicker(false)}
                      className="text-stone-500 hover:text-stone-900"
                    >
                      Close
                    </button>
                  </div>
                  <div className="grid grid-cols-4 gap-2 max-h-56 overflow-y-auto pr-1">
                    {PRODUCT_IMAGE_LIBRARY.map((item) => {
                      const active = prodImageUrl === item.imageUrl;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            const oldUrl = prodImageUrl;
                            setProdImageUrl(item.imageUrl);
                            setProdImageSource('library');
                            setShowLibraryPicker(false);
                            setAssistHint(`Selected "${item.label}" illustrative preview.`);
                            if (oldUrl && oldUrl !== item.imageUrl) {
                              void cleanupRemovedStorageAsset(oldUrl);
                            }
                          }}
                          className={`p-1.5 rounded-xl border text-center flex flex-col items-center gap-1 transition-colors ${
                            active
                              ? 'border-orange-600 bg-amber-100/80'
                              : 'border-amber-200 hover:bg-amber-50 bg-white'
                          }`}
                        >
                          <img src={item.imageUrl} alt={item.label} className="w-10 h-10 object-contain" />
                          <span className="text-[10px] font-medium text-[#291D14] line-clamp-1">{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="lg:col-span-4 space-y-2">
              <label className="block text-xs font-medium text-stone-700">
                Gallery Photos ({prodAdditionalImages.length}/5 optional)
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#FFFDF5] border border-amber-300/80 hover:bg-amber-50 text-[#291D14] text-xs font-semibold rounded-xl cursor-pointer whitespace-nowrap shrink-0">
                  {galleryUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5 text-orange-600" />}
                  <span>{galleryUploading ? 'Uploading...' : 'Add Gallery'}</span>
                  <input
                    type="file"
                    multiple
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleGalleryImageUpload}
                    disabled={galleryUploading || prodAdditionalImages.length >= 5}
                    className="hidden"
                  />
                </label>
                {prodAdditionalImages.map((imgUrl, idx) => (
                  <div key={`${imgUrl}-${idx}`} className="relative group">
                    <img
                      src={imgUrl}
                      alt={`Gallery ${idx + 1}`}
                      referrerPolicy="no-referrer"
                      className="w-9 h-9 rounded-lg object-cover border border-amber-300"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const nextGallery = prodAdditionalImages.filter((_, i) => i !== idx);
                        setProdAdditionalImages(nextGallery);
                        if (prodImageUrl === imgUrl) {
                          const fallback = resolveProductPrimaryImage({ additionalImages: nextGallery });
                          setProdImageUrl(fallback.url);
                          setProdImageSource(fallback.source);
                        }
                        if (!nextGallery.includes(imgUrl)) {
                          void cleanupRemovedStorageAsset(imgUrl);
                        }
                      }}
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-red-600 text-white rounded-full flex items-center justify-center text-[10px]"
                      title="Remove gallery photo"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-3 flex flex-col sm:flex-row lg:flex-col items-start lg:items-end justify-between gap-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-stone-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={prodShowInStorefront}
                    onChange={(e) => setProdShowInStorefront(e.target.checked)}
                  />
                  <span>Show on Mini Store</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-stone-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={prodAvailableForOrdering}
                    onChange={(e) => setProdAvailableForOrdering(e.target.checked)}
                  />
                  <span>Orderable Online</span>
                </label>
              </div>
              <button
                type="submit"
                disabled={busy || imageUploading || galleryUploading}
                className="inline-flex items-center gap-2 px-5 py-2.5 min-h-[40px] text-xs font-semibold text-white vv-amber-glow rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                <span>{editingProdId ? 'Update Product' : 'Save Product'}</span>
              </button>
            </div>
          </div>
        </form>

        <div id="vv-inventory-print" className="vv-surface-3d vv-print-white rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-stone-900">
                Products ({visibleProducts.length})
              </h3>
              <p className="text-[11px] text-stone-500">
                {snapshot.business.name} · Single Source of Truth synced directly to your Mini Store
                <span className="hidden print:inline">
                  {' '}
                  · Filter: {inventoryFilter === 'low' ? 'Low Stock' : inventoryFilter === 'archived' ? 'Archived' : 'Active'}
                  {' '}
                  · Printed: {new Date().toLocaleDateString('en-IN')}
                </span>
              </p>
            </div>
            <div className="no-print flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  const res = printTargetOnly('vv-inventory-print');
                  if (!res.ok) setError(res.error || 'Unable to print inventory report.');
                }}
                disabled={visibleProducts.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/90 text-[#291D14] rounded-xl hover:bg-amber-100/70 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Printer className="w-3.5 h-3.5 text-orange-600" />
                <span>Print Inventory</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadInventoryPdf}
                disabled={visibleProducts.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Save PDF</span>
              </button>
              <div className="inline-flex p-1 bg-amber-100/70 rounded-xl text-xs">
                <button
                  type="button"
                  onClick={() => setInventoryFilter('active')}
                  className={`px-3 py-1 rounded-lg font-medium whitespace-nowrap ${
                    inventoryFilter === 'active' ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs' : 'text-[#5C4328]'
                  }`}
                >
                  Active ({activeProducts.length})
                </button>
                <button
                  type="button"
                  onClick={() => setInventoryFilter('low')}
                  className={`px-3 py-1 rounded-lg font-medium whitespace-nowrap ${
                    inventoryFilter === 'low' ? 'bg-orange-600 text-white' : 'text-stone-600'
                  }`}
                >
                  Low Stock ({snapshot.lowStockProducts.length})
                </button>
                <button
                  type="button"
                  onClick={() => setInventoryFilter('archived')}
                  className={`px-3 py-1 rounded-lg font-medium whitespace-nowrap ${
                    inventoryFilter === 'archived' ? 'bg-stone-700 text-white' : 'text-stone-600'
                  }`}
                >
                  Archived ({archivedProducts.length})
                </button>
              </div>
            </div>
          </div>

          {visibleProducts.length === 0 ? (
            <p className="text-sm text-stone-500 py-6 text-center">
              {inventoryFilter === 'archived'
                ? 'No archived products.'
                : inventoryFilter === 'low'
                  ? 'No products are currently below minimum stock.'
                  : t.empty.noProducts}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2 pr-3 font-semibold">Product</th>
                    <th className="py-2 pr-3 font-semibold">Category</th>
                    <th className="py-2 pr-3 text-right font-semibold">Buy</th>
                    <th className="py-2 pr-3 text-right font-semibold">Sell / MRP</th>
                    <th className="py-2 pr-3 text-right font-semibold">Available Stock</th>
                    <th className="no-print py-2 text-right font-semibold">Manage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {visibleProducts.map((p) => {
                    const isLow = p.availableStock <= p.minStockLevel;
                    const resolvedThumb = resolveProductPrimaryImage(p);
                    const hasValidThumb = isSafeImageSrc(resolvedThumb.url) && !brokenImages[p.id];
                    return (
                      <tr key={p.id} className={p.isActive === false ? 'opacity-70 bg-stone-50/60' : ''}>
                        <td className="py-2.5 pr-3 font-semibold text-stone-900">
                          <div className="flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => {
                                setDetailProduct(p);
                                setDetailImageIdx(0);
                              }}
                              className="shrink-0 focus:outline-none"
                              title="View product details"
                            >
                              {hasValidThumb ? (
                                <img
                                  src={resolveApiAssetUrl(resolvedThumb.url)}
                                  alt={p.name}
                                  referrerPolicy="no-referrer"
                                  onError={() => setBrokenImages((prev) => ({ ...prev, [p.id]: true }))}
                                  className="w-10 h-10 rounded-lg object-cover border border-amber-200 hover:border-orange-500 transition-colors"
                                />
                              ) : (
                                <div className="w-10 h-10 rounded-lg border border-amber-200 bg-amber-50/70 flex items-center justify-center">
                                  <Package className="w-4 h-4 text-amber-700/70" />
                                </div>
                              )}
                            </button>
                            <div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDetailProduct(p);
                                    setDetailImageIdx(0);
                                  }}
                                  className="text-left hover:text-[#C2410C]"
                                >
                                  {p.name}
                                </button>
                                {p.brand && <span className="text-stone-500 font-normal">({p.brand})</span>}
                                {hasValidThumb &&
                                  (resolvedThumb.source === 'library' || resolvedThumb.source === 'ai_illustration') && (
                                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-100 text-[#9A3412]">
                                      {resolvedThumb.source === 'ai_illustration' ? 'AI Preview' : 'Library'}
                                    </span>
                                  )}
                                {isLow && p.isActive !== false && (
                                  <span className="text-orange-700 font-semibold text-[11px]">· Low Stock</span>
                                )}
                                {p.isActive === false && (
                                  <span className="text-stone-600 font-semibold text-[11px]">· Archived</span>
                                )}
                              </div>
                              <div className="text-[11px] font-normal text-stone-500">
                                {p.showInStorefront === false ? 'Hidden from Store' : 'Storefront Live'}
                                {' · '}
                                {p.availableForOrdering === false ? 'Ordering Paused' : 'Online Ordering On'}
                                {p.additionalImages && p.additionalImages.length > 0
                                  ? ` · +${p.additionalImages.length} gallery`
                                  : ''}
                                {(p.sku || p.barcode) && (
                                  <span className="ml-1.5 font-mono">
                                    · {p.sku ? `SKU: ${p.sku}` : ''}{p.sku && p.barcode ? ' / ' : ''}{p.barcode ? `EAN: ${p.barcode}` : ''}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 text-stone-600">{p.category}</td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums">₹{p.purchasePrice}</td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums">
                          <span className="font-semibold text-stone-900">₹{p.sellingPrice}</span>
                          {p.originalPrice && p.originalPrice > p.sellingPrice && (
                            <span className="ml-1.5 text-[11px] text-stone-400 line-through">
                              ₹{p.originalPrice}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono font-bold tabular-nums">
                          {p.availableStock} {p.unit}
                        </td>
                        <td className="no-print py-2.5 text-right">
                          <div className="inline-flex items-center gap-1">
                            {p.isActive !== false && (
                              <>
                                <button
                                  type="button"
                                  disabled={busyProductId === p.id}
                                  onClick={() => void handleAdjustStock(p.id, -1)}
                                  className="p-2 bg-stone-100 hover:bg-stone-200 rounded-md disabled:opacity-50"
                                  title="Decrease 1"
                                >
                                  <Minus className="w-3 h-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={busyProductId === p.id}
                                  onClick={() => void handleAdjustStock(p.id, 1)}
                                  className="p-2 bg-amber-100 hover:bg-amber-200 rounded-md disabled:opacity-50"
                                  title="Increase 1"
                                >
                                  <Plus className="w-3 h-3" />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              disabled={busyProductId === p.id}
                              onClick={() => handleStartEditProduct(p)}
                              className="p-2 text-stone-700 hover:bg-amber-100 rounded-md disabled:opacity-50"
                              title="Edit Product"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={busyProductId === p.id}
                              onClick={() => void handleToggleProductActive(p)}
                              className="p-2 text-amber-800 hover:bg-amber-100 rounded-md disabled:opacity-50"
                              title={p.isActive === false ? 'Restore to Active Catalog' : 'Archive Product'}
                            >
                              {busyProductId === p.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : p.isActive === false ? (
                                <ArchiveRestore className="w-3.5 h-3.5" />
                              ) : (
                                <Archive className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={busyProductId === p.id}
                              onClick={() => void handleDeleteProduct(p.id)}
                              className={`rounded-md text-[11px] font-semibold disabled:opacity-50 ${
                                confirmDeleteId === p.id
                                  ? 'px-2 py-1.5 bg-red-600 text-white'
                                  : 'p-2 text-red-600 hover:bg-red-50'
                              }`}
                              title={confirmDeleteId === p.id ? 'Click again to confirm deletion' : 'Delete'}
                            >
                              {confirmDeleteId === p.id ? 'Confirm?' : <Trash2 className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Stock Movements History */}
        <div className="no-print vv-surface-3d rounded-2xl p-6 space-y-3">
          <h3 className="text-base font-bold text-stone-900">Recent Stock Movements ({snapshot.stockMovements.length})</h3>
          {snapshot.stockMovements.length === 0 ? (
            <p className="text-xs text-stone-500">No stock movements recorded yet.</p>
          ) : (
            <div className="overflow-x-auto max-h-64">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-amber-200/70 text-stone-500">
                    <th className="py-2 pr-3 font-semibold">Product</th>
                    <th className="py-2 pr-3 font-semibold">Movement</th>
                    <th className="py-2 pr-3 text-right font-semibold">Delta</th>
                    <th className="py-2 pr-3 text-right font-semibold">Balance After</th>
                    <th className="py-2 font-semibold">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {snapshot.stockMovements.slice(0, 20).map((m) => (
                    <tr key={m.id}>
                      <td className="py-2 pr-3 font-medium text-stone-900">{m.productName}</td>
                      <td className="py-2 pr-3 text-orange-700 font-medium">{m.movementType}</td>
                      <td className="py-2 pr-3 text-right font-mono tabular-nums">
                        {m.quantityDelta > 0 ? `+${m.quantityDelta}` : m.quantityDelta}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono font-bold tabular-nums">{m.balanceAfter}</td>
                      <td className="py-2 text-stone-500">{m.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

      {/* Inventory Product Details Modal */}
      {detailProduct && (() => {
        const gallery = buildProductImageGallery(detailProduct);
        const activeImg = gallery[detailImageIdx] || gallery[0] || '';
        const resolvedPrimary = resolveProductPrimaryImage(detailProduct);
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={detailProduct.name}
            onClick={(e) => {
              if (e.target === e.currentTarget) setDetailProduct(null);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#291D14]/45 backdrop-blur-xs"
          >
            <div className="vv-surface-3d vv-animate-modal rounded-3xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
              <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
                <div className="text-xs font-bold text-[#9A3412] truncate">
                  {detailProduct.brand ? `${detailProduct.brand} · ` : ''}
                  {detailProduct.category}
                </div>
                <button
                  type="button"
                  onClick={() => setDetailProduct(null)}
                  className="p-1.5 text-stone-500 hover:text-stone-900 rounded-lg"
                  aria-label="Close product details"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="relative aspect-[4/3] w-full rounded-2xl overflow-hidden bg-amber-50 border border-amber-200 flex items-center justify-center">
                {activeImg ? (
                  <img
                    src={resolveApiAssetUrl(activeImg)}
                    alt={detailProduct.name}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <Package className="w-12 h-12 text-amber-700/50" />
                )}
              </div>

              {gallery.length > 1 && (
                <div className="flex flex-wrap gap-2">
                  {gallery.map((imgUrl, idx) => (
                    <button
                      key={`${imgUrl}-${idx}`}
                      type="button"
                      onClick={() => setDetailImageIdx(idx)}
                      className={`w-14 h-14 rounded-xl overflow-hidden border-2 ${
                        detailImageIdx === idx ? 'border-orange-600' : 'border-amber-200'
                      }`}
                    >
                      <img src={resolveApiAssetUrl(imgUrl)} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    </button>
                  ))}
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-xl font-bold text-stone-900">{detailProduct.name}</h3>
                  {resolvedPrimary.url &&
                    (resolvedPrimary.source === 'library' || resolvedPrimary.source === 'ai_illustration') && (
                      <span className="text-[10px] font-medium px-2 py-0.5 rounded bg-amber-100 text-[#9A3412]">
                        {resolvedPrimary.source === 'ai_illustration' ? 'AI Preview' : 'Library'}
                      </span>
                    )}
                </div>
                {detailProduct.description && (
                  <p className="text-xs text-stone-600 leading-relaxed">{detailProduct.description}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3 p-3 bg-[#FFFDF5] border border-amber-200 rounded-2xl text-xs">
                <div>
                  <div className="text-stone-500">Selling Price</div>
                  <div className="font-mono font-bold text-base text-[#C2410C] tabular-nums">
                    ₹{detailProduct.sellingPrice.toLocaleString('en-IN')} / {detailProduct.unit}
                  </div>
                </div>
                <div>
                  <div className="text-stone-500">Available Stock</div>
                  <div className="font-mono font-bold text-base text-stone-900 tabular-nums">
                    {detailProduct.availableStock} {detailProduct.unit}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setDetailProduct(null)}
                  className="px-4 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-xl"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = detailProduct;
                    setDetailProduct(null);
                    handleStartEditProduct(target);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Edit Product</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
    );
  }

  // SALES RETURNS MODE
  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-700">{error}</div>
      )}
      {statusMsg && (
        <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-900">
          {statusMsg}
        </div>
      )}

      <form onSubmit={handleRecordReturn} className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-amber-200/60 pb-3">
          <RotateCcw className="w-5 h-5 text-orange-600" />
          <div>
            <h2 className="text-lg font-bold text-stone-900">Process Sales Return &amp; Refund</h2>
            <p className="text-xs text-stone-500">
              Validates maximum eligible return quantity, restores available stock, and updates P&amp;L &amp; customer credit.
            </p>
          </div>
        </div>

        {returnableSales.length === 0 ? (
          <p className="text-sm text-stone-500 py-4">{t.empty.noSales}</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Invoice</label>
              <select
                value={selectedSale?.id || ''}
                onChange={(e) => {
                  setRetSaleId(e.target.value);
                  setRetItemId('');
                }}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                {returnableSales.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.invoiceNumber} · ₹{s.netAmount} ({s.customerName || 'Walk-in'})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Line Item</label>
              <select
                value={selectedItem?.id || ''}
                onChange={(e) => setRetItemId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                {selectedSale?.items.map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.productName} (Eligible: {Math.max(0, it.quantity - it.returnedQuantity)} {it.unit})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Return Quantity</label>
              <input
                type="number"
                required
                min="0.01"
                step="0.01"
                max={selectedItem ? Math.max(0.01, selectedItem.quantity - selectedItem.returnedQuantity) : undefined}
                value={retQty}
                onChange={(e) => setRetQty(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Refund Mode</label>
              <select
                value={retRefundMode}
                onChange={(e) => setRetRefundMode(e.target.value as 'Cash' | 'UPI' | 'CreditAdjustment')}
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              >
                <option value="Cash">Cash Refund</option>
                <option value="UPI">UPI Refund</option>
                <option value="CreditAdjustment">Adjust Customer Udhaar</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700 mb-1">Reason</label>
              <input
                type="text"
                value={retReason}
                onChange={(e) => setRetReason(e.target.value)}
                placeholder="Damaged / Customer exchange"
                className="w-full px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl"
              />
            </div>
          </div>
        )}

        {returnableSales.length > 0 && (
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Confirm Sales Return</span>
            </button>
          </div>
        )}
      </form>

      <div className="vv-surface-3d rounded-2xl p-6 space-y-4">
        <h3 className="text-base font-bold text-stone-900">Recorded Returns ({snapshot.salesReturns.length})</h3>
        {snapshot.salesReturns.length === 0 ? (
          <p className="text-sm text-stone-500 py-6 text-center">No sales returns recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-amber-200/70 text-stone-500">
                  <th className="py-2 pr-3 font-semibold">Date</th>
                  <th className="py-2 pr-3 font-semibold">Invoice</th>
                  <th className="py-2 pr-3 font-semibold">Item</th>
                  <th className="py-2 pr-3 text-right font-semibold">Qty Returned</th>
                  <th className="py-2 pr-3 font-semibold">Refund Mode</th>
                  <th className="py-2 text-right font-semibold">Refund Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {snapshot.salesReturns.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 pr-3 tabular-nums text-stone-600">{r.returnDate}</td>
                    <td className="py-2.5 pr-3 font-mono font-semibold text-stone-900">{r.invoiceNumber || r.saleId}</td>
                    <td className="py-2.5 pr-3 text-stone-800">{r.productName || 'Item'}</td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums">{r.returnedQuantity}</td>
                    <td className="py-2.5 pr-3 text-orange-700 font-medium">{r.refundMode}</td>
                    <td className="py-2.5 text-right font-mono font-bold tabular-nums">
                      ₹{r.returnAmount.toLocaleString('en-IN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

