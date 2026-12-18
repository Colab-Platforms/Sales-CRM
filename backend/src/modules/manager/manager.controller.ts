import { Response } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import ManagerService from "./manager.service.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import { ttlCache } from "@/utils/ttlCache.js";
import { managerAnalyticsService } from "./manager.analytics.js";
import { validateAnalyticsQuery } from "./manager.analytics.validators.js";
import { isDrillMetric, segmentReportService } from "./manager.segment-report.js";
import { XLSX_MIME } from "../report-automation/report-automation.xlsx.js";

// Several managers/tabs asking for the same dashboard within a minute share one computation. Short, because it also carries live salesperson status.
const analyticsResults = ttlCache<unknown>(60_000);

const managerService = new ManagerService();

export const listMyGroups = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await managerService.listMyGroups(req.user!.id);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await managerService.getGroupById(req.user!.id, req.params.groupId as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const listMySalespersons = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await managerService.listMySalespersons(req.user!.id);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getAnalyticsOverview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const result = await analyticsResults(managerAnalyticsService, JSON.stringify(["overview", req.user!.id, req.user!.role, value]), () => managerAnalyticsService.overview(req.user!, value));
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

/** Every order behind the Sales & Revenue figures, as a CSV download, for the same scope and filters. */
export const exportSalesOrdersCsv = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const csv = await managerAnalyticsService.ordersExport(req.user!, value);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="sales-orders-${value.from}_${value.to}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    res.status(STATUS_CODES.OK).send(csv);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getSalespersonAnalytics = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery({ ...req.query, salespersonId: req.params.salespersonId });
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const result = await analyticsResults(managerAnalyticsService, JSON.stringify(["salesperson", req.user!.id, req.user!.role, value]), () => managerAnalyticsService.salesperson(req.user!, value));
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const positive = (v: unknown, fallback: number) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

export const getSegmentReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    await managerAnalyticsService.assertReportRequest(req.user!, value);
    const result = await segmentReportService.report(req.user!, value, positive(req.query.page, 1), positive(req.query.pageSize, 25), req.query.view === "excluded" ? "excluded" : "listed");
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getSegmentLeadHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const leadId = String(req.params.leadId);
    if (!GUID.test(leadId)) return sendResponse(res, false, null, "Invalid lead id", STATUS_CODES.BAD_REQUEST);
    const result = await segmentReportService.history(req.user!, value, leadId);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

/** The currently filtered segment (leads + their activity) as an Excel workbook. */
export const exportSegmentReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const salesperson = await managerAnalyticsService.assertReportRequest(req.user!, value);
    const { buffer, filename } = await segmentReportService.exportXlsx(req.user!, value, salesperson);
    res.setHeader("Content-Type", XLSX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.status(STATUS_CODES.OK).send(buffer);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

/** The records behind one metric card of the segment report. */
export const getSegmentDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const metric = req.query.metric;
    if (!isDrillMetric(metric)) return sendResponse(res, false, null, "Unknown metric", STATUS_CODES.BAD_REQUEST);
    await managerAnalyticsService.assertReportRequest(req.user!, value);
    const result = await segmentReportService.details(req.user!, value, metric, positive(req.query.page, 1), positive(req.query.pageSize, 25));
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const exportSegmentDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAnalyticsQuery(req.query);
    if (error) return sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const metric = req.query.metric;
    if (!isDrillMetric(metric)) return sendResponse(res, false, null, "Unknown metric", STATUS_CODES.BAD_REQUEST);
    await managerAnalyticsService.assertReportRequest(req.user!, value);
    const { buffer, filename } = await segmentReportService.exportDetailsXlsx(req.user!, value, metric);
    res.setHeader("Content-Type", XLSX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
    res.status(STATUS_CODES.OK).send(buffer);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};
