import { promises as fs } from "fs";
import { DateTime } from "luxon";
import prisma from "@/lib/prisma";
import { ensureUserCvDir, writeUserCvFile } from "@/lib/cv-core/storage";
import { setCvSource } from "@/lib/cv-core/source";
import { createJobRunner } from "@/lib/background-jobs/jobRunner";
import { trackCvImport } from "@/lib/telemetry/server";

async function getImportPdfCv() {
  const module = await import("@/lib/features/import-pdf/service");
  return module.importPdfCv;
}

const CV_SECTIONS = ["experience", "education", "projects"];

/**
 * Résumé de l'extraction, sans donnée personnelle : sert à décider et à journaliser un rejet.
 */
function summarizeCvContent(content) {
  try {
    const parsed = JSON.parse(content);
    const header = parsed?.header || {};
    const counts = Object.fromEntries(
      CV_SECTIONS.map((key) => [key, Array.isArray(parsed?.[key]) ? parsed[key].length : 0])
    );
    return {
      parsed: true,
      hasName: (header.full_name || "").trim().length > 0,
      hasTitle: (header.current_title || "").trim().length > 0,
      ...counts,
    };
  } catch (error) {
    console.error("Erreur lors de la validation du CV:", error);
    return { parsed: false };
  }
}

/**
 * Un CV est accepté dès qu'il a un vrai contenu (expérience, formation ou projet) :
 * le nom peut manquer (en-tête graphique, nom dans une image…), l'utilisateur le complète ensuite.
 * Sans contenu, il faut au moins le nom et l'intitulé. Rejet = document qui ne ressemble pas à un CV.
 */
function validateCvContent(summary) {
  if (!summary.parsed) return false;
  const hasContent = CV_SECTIONS.some((key) => summary[key] > 0);
  return hasContent || (summary.hasName && summary.hasTitle);
}

async function cleanupResources({ upload }) {
  try {
    if (upload?.directory) {
      await fs.rm(upload.directory, { recursive: true, force: true });
    }
  } catch (error) {
    console.error("Impossible de nettoyer le dossier temporaire (upload)", error);
  }
}

async function isFirstImport(userId) {
  try {
    const importCount = await prisma.cvFile.count({
      where: { userId, createdBy: 'import-pdf' },
    });
    return importCount === 0;
  } catch (error) {
    console.error(`Erreur lors de la vérification du premier import pour l'utilisateur ${userId}:`, error);
    return false;
  }
}

const { schedule: scheduleImportPdfJob, run: runImportPdfJob } = createJobRunner({
  name: 'importPdf',

  getService: getImportPdfCv,

  cleanup: cleanupResources,

  beforeRun: async ({ user, upload }) => {
    await ensureUserCvDir(user.id);

    const pdfFilePath = upload.saved?.path;
    if (!pdfFilePath) {
      throw new Error('Chemin du fichier PDF manquant');
    }

    try {
      await fs.access(pdfFilePath);
    } catch (error) {
      throw new Error(`Fichier PDF introuvable : ${pdfFilePath}`);
    }
  },

  prepareInput: async ({ user, upload }, signal) => {
    const userId = user.id;
    const isFirstPdfImport = await isFirstImport(userId);
    console.log(`[importPdfJob] Premier import pour l'utilisateur ${userId}: ${isFirstPdfImport}`);

    return {
      pdfFilePath: upload.saved.path,
      signal,
      userId,
      isFirstImport: isFirstPdfImport,
    };
  },

  handleResult: async ({ jobInput, result, userId }) => {
    const { upload } = jobInput;
    const { content: cvContent, language: detectedLanguage } = result;

    console.log(`[importPdfJob] Langue du PDF : ${detectedLanguage}`);

    // Validation du contenu
    const summary = summarizeCvContent(cvContent);
    if (!validateCvContent(summary)) {
      console.warn(`[importPdfJob] Document rejeté (pas un CV) pour ${userId} :`, JSON.stringify(summary));
      throw new Error(JSON.stringify({ translationKey: 'errors.api.openai.notACv' }));
    }
    if (!summary.hasName) {
      console.warn(`[importPdfJob] CV importé sans nom pour ${userId} :`, JSON.stringify(summary));
    }

    // Générer le nom de fichier
    const filename = `${DateTime.now().toFormat('yyyyMMddHHmmssSSS')}.json`;

    // Sauvegarder le CV
    await writeUserCvFile(userId, filename, cvContent);

    // Créer/mettre à jour l'entrée en base
    await prisma.cvFile.upsert({
      where: { userId_filename: { userId, filename } },
      update: { language: detectedLanguage },
      create: { userId, filename, language: detectedLanguage },
    });

    // Enregistrer la source PDF
    const pdfFileName = upload.saved?.name || upload.name;
    if (pdfFileName) {
      try {
        await setCvSource(userId, filename, 'pdf', pdfFileName, 'import-pdf', null);
      } catch (sourceError) {
        console.error(`Impossible d'enregistrer la source pour ${filename}:`, sourceError);
      }
    }

    console.log(`[importPdfJob] CV importé avec succès : ${filename}`);

    // Calculer la taille du fichier pour le tracking
    let fileSize = 0;
    try {
      const stats = await fs.stat(upload.saved.path);
      fileSize = stats.size;
    } catch (e) {
      console.warn('[importPdfJob] Impossible de récupérer la taille du fichier');
    }

    const isFirstPdfImport = await isFirstImport(userId);

    return {
      data: { files: [filename] },
      trackingData: { fileSize, isFirstImport: isFirstPdfImport },
    };
  },

  trackSuccess: async ({ userId, deviceId, duration, fileSize, isFirstImport }) => {
    await trackCvImport({
      userId,
      deviceId: deviceId || null,
      fileSize: fileSize || 0,
      duration,
      status: 'success',
      isFirstImport: isFirstImport || false,
    });
  },

  trackError: async ({ userId, deviceId, duration, error }) => {
    await trackCvImport({
      userId,
      deviceId: deviceId || null,
      fileSize: 0,
      duration,
      status: 'error',
      error,
      isFirstImport: false,
    });
  },
});

export { scheduleImportPdfJob, runImportPdfJob };
