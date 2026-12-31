"use client";

import { useState } from "react";
import { convertToWebP } from "@/lib/image-utils";

export interface SwiftGramUploadedFile {
    url: string;
    key: string;
    name?: string;
    size?: number;
}

export interface UseSwiftGramUploadOptions {
    onClientUploadComplete?: (res: SwiftGramUploadedFile[]) => void;
    onUploadError?: (error: Error) => void;
    autoConvertToWebP?: boolean;
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
}

/**
 * React hook to upload files through the local SwiftGram API route (/api/upload).
 * Secara otomatis mengonversi & mengompresi gambar ke format WebP sebelum diupload
 * untuk memastikan payload ringan, cepat, dan kompatibel dengan Telegram storage.
 */
export function useSwiftGramUpload(
    endpointOrOptions?: string | UseSwiftGramUploadOptions,
    maybeOptions?: UseSwiftGramUploadOptions
) {
    const options = typeof endpointOrOptions === "object" ? endpointOrOptions : (maybeOptions || {});
    const [isUploading, setIsUploading] = useState(false);

    const startUpload = async (files: File[]): Promise<SwiftGramUploadedFile[]> => {
        if (!files || files.length === 0) return [];
        setIsUploading(true);

        try {
            // Dapatkan konfigurasi upload resmi dari server (untuk admin terotorisasi)
            let directConfig: { baseUrl: string; apiKey: string } | null = null;
            try {
                const authRes = await fetch("/api/upload", { method: "GET" });
                if (authRes.ok) {
                    const authData = await authRes.json();
                    if (authData.success && authData.baseUrl && authData.apiKey) {
                        directConfig = { baseUrl: authData.baseUrl.replace(/\/+$/, ""), apiKey: authData.apiKey };
                    }
                } else {
                    const errData = await authRes.json().catch(() => ({}));
                    if (errData.error && errData.error.includes("SWIFTGRAM_API_KEY")) {
                        throw new Error(errData.error);
                    }
                }
            } catch (authErr: any) {
                if (authErr.message?.includes("SWIFTGRAM_API_KEY")) {
                    throw authErr;
                }
                console.warn("Direct upload config fetch failed, will use server proxy:", authErr);
            }

            const baseMaxWidth = options.maxWidth || 1920;
            const baseMaxHeight = options.maxHeight || 1920;
            const baseQuality = options.quality || 0.82;

            type DirectUploadAttempt =
                | { ok: true; result: SwiftGramUploadedFile }
                | { ok: false; status?: number; errorMessage: string; retryableForWaf: boolean };

            type DirectUploadResponse = {
                success?: boolean;
                message?: string;
                error?: string;
                data?: {
                    id?: string;
                    original_name?: string;
                    size?: number;
                };
            };

            const attemptDirectUpload = async (targetFile: File): Promise<DirectUploadAttempt> => {
                if (!directConfig) {
                    return { ok: false, errorMessage: "Direct upload config tidak tersedia", retryableForWaf: false };
                }

                const fd = new FormData();
                fd.append("file", targetFile, targetFile.name);

                try {
                    const directRes = await fetch(`${directConfig.baseUrl}/api/upload`, {
                        method: "POST",
                        headers: {
                            "X-API-KEY": directConfig.apiKey,
                            "Accept": "application/json",
                        },
                        body: fd,
                    });

                    const raw = await directRes.text();
                    let directData: DirectUploadResponse = {};
                    try {
                        directData = raw ? (JSON.parse(raw) as DirectUploadResponse) : {};
                    } catch {
                        directData = {};
                    }

                    if (directRes.ok && directData.success && directData.data?.id) {
                        return {
                            ok: true,
                            result: {
                                url: `${directConfig.baseUrl}/api/gateway/${directData.data.id}`,
                                key: directData.data.id,
                                name: directData.data.original_name || targetFile.name,
                                size: directData.data.size || targetFile.size,
                            },
                        };
                    }

                    const errorMessage =
                        directData.message ||
                        directData.error ||
                        (raw && raw.length < 150 ? raw : `HTTP ${directRes.status} ${directRes.statusText}`);

                    const isInvalidApiKey = errorMessage.toLowerCase().includes("invalid api key");
                    const retryableForWaf = directRes.status === 403 && !isInvalidApiKey;

                    return {
                        ok: false,
                        status: directRes.status,
                        errorMessage,
                        retryableForWaf,
                    };
                } catch (directErr: unknown) {
                    // Fetch throw pada cross-origin upload umumnya terjadi akibat CORS error dari respons 403 Cloudflare/WAF
                    return {
                        ok: false,
                        errorMessage: directErr instanceof Error ? directErr.message : String(directErr),
                        retryableForWaf: true,
                    };
                }
            };

            const results: SwiftGramUploadedFile[] = [];

            for (const originalFile of files) {
                let file = originalFile;
                const isImage = originalFile.type.startsWith("image/");

                // Konversi gambar apa pun secara otomatis ke WebP sebelum di-upload
                if (options.autoConvertToWebP !== false && isImage) {
                    try {
                        file = await convertToWebP(originalFile, {
                            maxWidth: baseMaxWidth,
                            maxHeight: baseMaxHeight,
                            quality: baseQuality,
                        });
                    } catch (convErr: unknown) {
                        const msg = convErr instanceof Error ? convErr.message : String(convErr);
                        console.error("Gagal mengonversi gambar ke WebP:", convErr);
                        throw new Error(`Gagal mengonversi gambar ke WebP: ${msg}`);
                    }
                }

                let uploaded = false;
                let lastDirectError = "";

                // 1. Prioritaskan Direct Upload dari browser (menghindari blokir IP Datacenter Vercel oleh hosting)
                if (directConfig) {
                    const attempt1 = await attemptDirectUpload(file);
                    if (attempt1.ok) {
                        results.push(attempt1.result);
                        uploaded = true;
                    } else {
                        lastDirectError = attempt1.errorMessage;
                        console.warn("Direct upload gagal:", attempt1.status ?? "NETWORK/CORS", attempt1.errorMessage);

                        if (attempt1.retryableForWaf && isImage) {
                            // Attempt 2: Re-encode ulang dari originalFile ke WebP dengan quality sedikit berbeda untuk mengubah signature byte biner
                            console.warn("Direct upload blocked (kemungkinan WAF false positive), mencoba re-encode WebP...");
                            try {
                                const retryQuality = Math.max(0.65, Number((baseQuality - 0.04).toFixed(2)));
                                file = await convertToWebP(originalFile, {
                                    maxWidth: baseMaxWidth,
                                    maxHeight: baseMaxHeight,
                                    quality: retryQuality,
                                    force: true,
                                    outputFormat: "image/webp",
                                });
                                const attempt2 = await attemptDirectUpload(file);
                                if (attempt2.ok) {
                                    results.push(attempt2.result);
                                    uploaded = true;
                                } else {
                                    lastDirectError = attempt2.errorMessage;
                                    console.warn("Direct upload retry WebP gagal:", attempt2.status ?? "NETWORK/CORS", attempt2.errorMessage);

                                    if (attempt2.retryableForWaf) {
                                        // Attempt 3: Fallback konversi dari originalFile ke JPEG
                                        console.warn("Re-encode WebP masih diblokir, mencoba fallback konversi JPEG...");
                                        file = await convertToWebP(originalFile, {
                                            maxWidth: baseMaxWidth,
                                            maxHeight: baseMaxHeight,
                                            quality: 0.88,
                                            force: true,
                                            outputFormat: "image/jpeg",
                                        });
                                        const attempt3 = await attemptDirectUpload(file);
                                        if (attempt3.ok) {
                                            results.push(attempt3.result);
                                            uploaded = true;
                                        } else {
                                            lastDirectError = attempt3.errorMessage;
                                            console.warn("Direct upload fallback JPEG gagal:", attempt3.status ?? "NETWORK/CORS", attempt3.errorMessage);
                                        }
                                    }
                                }
                            } catch (retryErr: unknown) {
                                console.warn("Gagal re-encode gambar untuk retry direct upload:", retryErr);
                            }
                        }
                    }
                }

                // 2. Fallback melalui Server Proxy (/api/upload) jika direct upload tidak berhasil
                if (!uploaded) {
                    const proxyFormData = new FormData();
                    proxyFormData.append("file", file, file.name);

                    const res = await fetch("/api/upload", {
                        method: "POST",
                        body: proxyFormData,
                    });

                    const data = await res.json().catch(() => ({}));

                    if (!res.ok || !data.success || !data.data?.id) {
                        if (lastDirectError) {
                            console.warn("Server proxy fallback juga gagal. Direct upload error terakhir:", lastDirectError);
                        }
                        const errMsg = data.error || data.message || `Upload gagal dengan status ${res.status}`;
                        throw new Error(errMsg);
                    }

                    results.push({
                        url: data.data.url,
                        key: data.data.id,
                        name: data.data.original_name,
                        size: data.data.size,
                    });
                }
            }

            options.onClientUploadComplete?.(results);
            return results;
        } catch (err: any) {
            console.error("SwiftGram client upload error:", err);
            const errorObj = err instanceof Error ? err : new Error(String(err));
            options.onUploadError?.(errorObj);
            throw errorObj;
        } finally {
            setIsUploading(false);
        }
    };

    return {
        startUpload,
        isUploading,
    };
}

/**
 * Robust client-side helper to delete files from SwiftGram (or legacy storage).
 * Prioritizes direct browser DELETE to SwiftGram to completely bypass Cloudflare
 * datacenter IP blocks (WAF / Bot Fight Mode) that affect Vercel server requests.
 */
export async function deleteUploadedFile(keyOrUrl: string): Promise<{ success: boolean; error?: string }> {
    if (!keyOrUrl) return { success: true };

    const trimmed = keyOrUrl.trim();
    const uuidMatch = trimmed.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const swiftGramId = uuidMatch ? uuidMatch[0] : null;

    // 1. PRIORITAS UTAMA: Direct Browser Delete ke SwiftGram API
    // Request ini dikirim langsung dari browser pengguna (IP residensial) sehingga aman dari Cloudflare bot challenge
    if (swiftGramId) {
        try {
            const authRes = await fetch("/api/upload", { method: "GET" });
            if (authRes.ok) {
                const { baseUrl, apiKey } = await authRes.json();
                if (baseUrl && apiKey) {
                    const directRes = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/files/${swiftGramId}`, {
                        method: "DELETE",
                        headers: {
                            "X-API-KEY": apiKey,
                            "Accept": "application/json",
                        },
                    });

                    const result = await directRes.json().catch(() => null);
                    if (result?.message) {
                        console.log(`SwiftGram client delete [${swiftGramId}]:`, result.message);
                    }

                    if (directRes.ok || directRes.status === 404 || result?.success) {
                        return { success: true };
                    }
                }
            }
        } catch (directErr) {
            console.warn("Direct client DELETE error, falling back to server:", directErr);
        }
    }

    // 2. Fallback: Next.js Server Action deleteFiles
    try {
        const { deleteFiles } = await import("@/app/actions/novel-actions");
        const res = await deleteFiles(trimmed);
        if (res && res.success) {
            return { success: true };
        }
    } catch (err: any) {
        console.warn("Server action deleteFiles attempt failed, trying API route fallback:", err);
    }

    // 3. Fallback: Next.js API route DELETE /api/upload
    try {
        const apiRes = await fetch(`/api/upload?key=${encodeURIComponent(trimmed)}`, {
            method: "DELETE",
        });
        if (apiRes.ok) {
            const data = await apiRes.json().catch(() => ({}));
            if (data.success) {
                return { success: true };
            }
        }
    } catch (apiErr) {
        console.warn("API route DELETE fallback failed:", apiErr);
    }

    // If it reaches here, return notice but avoid crashing
    return { success: false, error: "Gagal menghapus file dari storage server" };
}
