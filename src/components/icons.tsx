import { createElement, forwardRef, type ReactNode } from "react";
import {
  Activity as LucideActivity,
  AlertTriangle as LucideAlertTriangle,
  ArrowLeft as LucideArrowLeft,
  ArrowRight as LucideArrowRight,
  ArrowUp as LucideArrowUp,
  ArrowUpRight as LucideArrowUpRight,
  Bell as LucideBell,
  BookOpen as LucideBookOpen,
  Bot as LucideBot,
  Boxes as LucideBoxes,
  Check as LucideCheck,
  CheckCircle2 as LucideCheckCircle2,
  ChevronDown as LucideChevronDown,
  CircleDashed as LucideCircleDashed,
  ClipboardList as LucideClipboardList,
  Clock as LucideClock,
  Construction as LucideConstruction,
  Copy as LucideCopy,
  CreditCard as LucideCreditCard,
  Download as LucideDownload,
  ExternalLink as LucideExternalLink,
  Eye as LucideEye,
  EyeOff as LucideEyeOff,
  FileText as LucideFileText,
  FileUp as LucideFileUp,
  Globe2 as LucideGlobe2,
  Hammer as LucideHammer,
  HardDriveDownload as LucideHardDriveDownload,
  Heart as LucideHeart,
  HelpCircle as LucideHelpCircle,
  Home as LucideHome,
  Info as LucideInfo,
  KeyRound as LucideKeyRound,
  LayoutDashboard as LucideLayoutDashboard,
  LifeBuoy as LucideLifeBuoy,
  Lightbulb as LucideLightbulb,
  Loader2 as LucideLoader2,
  Lock as LucideLock,
  LogIn as LucideLogIn,
  MailCheck as LucideMailCheck,
  Megaphone as LucideMegaphone,
  MessagesSquare as LucideMessagesSquare,
  Moon as LucideMoon,
  MoreHorizontal as LucideMoreHorizontal,
  Paperclip as LucidePaperclip,
  PiggyBank as LucidePiggyBank,
  Play as LucidePlay,
  Plus as LucidePlus,
  Power as LucidePower,
  RefreshCw as LucideRefreshCw,
  RotateCcw as LucideRotateCcw,
  RotateCw as LucideRotateCw,
  ScrollText as LucideScrollText,
  Search as LucideSearch,
  Server as LucideServer,
  Settings as LucideSettings,
  Settings2 as LucideSettings2,
  Shield as LucideShield,
  ShieldAlert as LucideShieldAlert,
  ShieldCheck as LucideShieldCheck,
  SkipForward as LucideSkipForward,
  Sparkles as LucideSparkles,
  Sun as LucideSun,
  ThumbsDown as LucideThumbsDown,
  ThumbsUp as LucideThumbsUp,
  Trash2 as LucideTrash2,
  TriangleAlert as LucideTriangleAlert,
  Trophy as LucideTrophy,
  Upload as LucideUpload,
  User as LucideUser,
  UserCog as LucideUserCog,
  Users as LucideUsers,
  Wallet as LucideWallet,
  Workflow as LucideWorkflow,
  Wrench as LucideWrench,
  X as LucideX,
  XCircle as LucideXCircle,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { useSeasonalTheme } from "../lib/seasonal";
import { ChristmasIcon } from "./icons/christmas/ChristmasIcon";

/**
 * Seasonal icon system.
 *
 * Every icon used by the app is exported here under the same name and prop
 * shape as its Lucide counterpart. During the Christmas season each one swaps
 * to its bundled With Icons Christmas equivalent; outside the season the
 * original Lucide icon renders unchanged. No network request is needed.
 */
const CHRISTMAS_ICON: Record<string, string> = {
  Activity: "Activity",
  AlertTriangle: "AlertTriangle",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  ArrowUp: "ArrowUp",
  ArrowUpRight: "ArrowUpRight",
  Bell: "Bell",
  BookOpen: "BookOpen",
  Bot: "Bot",
  Boxes: "Boxes",
  Check: "Check",
  CheckCircle2: "CheckCircle",
  ChevronDown: "ChevronDown",
  CircleDashed: "CircleDashed",
  ClipboardList: "ClipboardList",
  Clock: "Clock",
  Construction: "HardHat",
  Copy: "Copy",
  CreditCard: "CreditCard",
  Download: "Download",
  ExternalLink: "ExternalLink",
  Eye: "Eye",
  EyeOff: "EyeOff",
  FileText: "FileText",
  FileUp: "FileUp",
  Globe2: "Globe",
  Hammer: "Hammer",
  HardDriveDownload: "HardDrive",
  Heart: "Heart",
  HelpCircle: "HelpCircle",
  Home: "Home",
  Info: "InfoCircle",
  KeyRound: "KeyRound",
  LayoutDashboard: "LayoutDashboard",
  LifeBuoy: "LifeBuoy",
  Lightbulb: "Lightbulb",
  Loader2: "LoaderCircle",
  Lock: "Lock",
  LogIn: "LogIn",
  MailCheck: "MailCheck",
  Megaphone: "Megaphone",
  MessagesSquare: "MessageSquare",
  Moon: "Moon",
  MoreHorizontal: "MoreHorizontal",
  Paperclip: "Paperclip",
  PiggyBank: "PiggyBank",
  Play: "Play",
  Plus: "Plus",
  Power: "Power",
  RefreshCw: "Refresh",
  RotateCcw: "RotateCcw",
  RotateCw: "RotateCw",
  ScrollText: "ScrollText",
  Search: "Search",
  Server: "Server",
  Settings: "Settings",
  Settings2: "Settings2",
  Shield: "Shield",
  ShieldAlert: "ShieldAlert",
  ShieldCheck: "ShieldCheck",
  SkipForward: "SkipForward",
  Sparkles: "Sparkles",
  Sun: "Sun",
  ThumbsDown: "ThumbsDown",
  ThumbsUp: "ThumbsUp",
  Trash2: "Trash2",
  TriangleAlert: "AlertTriangle",
  Trophy: "Trophy",
  Upload: "Upload",
  User: "User",
  UserCog: "UserCog",
  Users: "Users",
  Wallet: "Wallet",
  Workflow: "Workflow",
  Wrench: "Wrench",
  X: "Close",
  XCircle: "XCircle",
};

function createIcon(name: string, Normal: LucideIcon) {
  const christmasIcon = CHRISTMAS_ICON[name];
  return forwardRef<SVGSVGElement, LucideProps>(function SeasonalIcon(
    { size, strokeWidth, absoluteStrokeWidth, color, className, children, ...rest },
    ref,
  ) {
    const seasonal = useSeasonalTheme();
    if (!seasonal) {
      return createElement(
        Normal,
        { size, strokeWidth, absoluteStrokeWidth, color, className, ref, ...rest },
        children as ReactNode,
      );
    }
    return createElement(
      ChristmasIcon,
      {
        icon: christmasIcon,
        size: size ?? 24,
        color,
        className,
        "data-seasonal-icon": name,
        ref,
        ...rest,
      },
      children as ReactNode,
    );
  });
}

export const Activity = createIcon("Activity", LucideActivity);
export const AlertTriangle = createIcon("AlertTriangle", LucideAlertTriangle);
export const ArrowLeft = createIcon("ArrowLeft", LucideArrowLeft);
export const ArrowRight = createIcon("ArrowRight", LucideArrowRight);
export const ArrowUp = createIcon("ArrowUp", LucideArrowUp);
export const ArrowUpRight = createIcon("ArrowUpRight", LucideArrowUpRight);
export const Bell = createIcon("Bell", LucideBell);
export const BookOpen = createIcon("BookOpen", LucideBookOpen);
export const Bot = createIcon("Bot", LucideBot);
export const Boxes = createIcon("Boxes", LucideBoxes);
export const Check = createIcon("Check", LucideCheck);
export const CheckCircle2 = createIcon("CheckCircle2", LucideCheckCircle2);
export const ChevronDown = createIcon("ChevronDown", LucideChevronDown);
export const CircleDashed = createIcon("CircleDashed", LucideCircleDashed);
export const ClipboardList = createIcon("ClipboardList", LucideClipboardList);
export const Clock = createIcon("Clock", LucideClock);
export const Construction = createIcon("Construction", LucideConstruction);
export const Copy = createIcon("Copy", LucideCopy);
export const CreditCard = createIcon("CreditCard", LucideCreditCard);
export const Download = createIcon("Download", LucideDownload);
export const ExternalLink = createIcon("ExternalLink", LucideExternalLink);
export const Eye = createIcon("Eye", LucideEye);
export const EyeOff = createIcon("EyeOff", LucideEyeOff);
export const FileText = createIcon("FileText", LucideFileText);
export const FileUp = createIcon("FileUp", LucideFileUp);
export const Globe2 = createIcon("Globe2", LucideGlobe2);
export const Hammer = createIcon("Hammer", LucideHammer);
export const HardDriveDownload = createIcon("HardDriveDownload", LucideHardDriveDownload);
export const Heart = createIcon("Heart", LucideHeart);
export const HelpCircle = createIcon("HelpCircle", LucideHelpCircle);
export const Home = createIcon("Home", LucideHome);
export const Info = createIcon("Info", LucideInfo);
export const KeyRound = createIcon("KeyRound", LucideKeyRound);
export const LayoutDashboard = createIcon("LayoutDashboard", LucideLayoutDashboard);
export const LifeBuoy = createIcon("LifeBuoy", LucideLifeBuoy);
export const Lightbulb = createIcon("Lightbulb", LucideLightbulb);
export const Loader2 = createIcon("Loader2", LucideLoader2);
export const Lock = createIcon("Lock", LucideLock);
export const LogIn = createIcon("LogIn", LucideLogIn);
export const MailCheck = createIcon("MailCheck", LucideMailCheck);
export const Megaphone = createIcon("Megaphone", LucideMegaphone);
export const MessagesSquare = createIcon("MessagesSquare", LucideMessagesSquare);
export const Moon = createIcon("Moon", LucideMoon);
export const MoreHorizontal = createIcon("MoreHorizontal", LucideMoreHorizontal);
export const Paperclip = createIcon("Paperclip", LucidePaperclip);
export const PiggyBank = createIcon("PiggyBank", LucidePiggyBank);
export const Play = createIcon("Play", LucidePlay);
export const Plus = createIcon("Plus", LucidePlus);
export const Power = createIcon("Power", LucidePower);
export const RefreshCw = createIcon("RefreshCw", LucideRefreshCw);
export const RotateCcw = createIcon("RotateCcw", LucideRotateCcw);
export const RotateCw = createIcon("RotateCw", LucideRotateCw);
export const ScrollText = createIcon("ScrollText", LucideScrollText);
export const Search = createIcon("Search", LucideSearch);
export const Server = createIcon("Server", LucideServer);
export const Settings = createIcon("Settings", LucideSettings);
export const Settings2 = createIcon("Settings2", LucideSettings2);
export const Shield = createIcon("Shield", LucideShield);
export const ShieldAlert = createIcon("ShieldAlert", LucideShieldAlert);
export const ShieldCheck = createIcon("ShieldCheck", LucideShieldCheck);
export const SkipForward = createIcon("SkipForward", LucideSkipForward);
export const Sparkles = createIcon("Sparkles", LucideSparkles);
export const Sun = createIcon("Sun", LucideSun);
export const ThumbsDown = createIcon("ThumbsDown", LucideThumbsDown);
export const ThumbsUp = createIcon("ThumbsUp", LucideThumbsUp);
export const Trash2 = createIcon("Trash2", LucideTrash2);
export const TriangleAlert = createIcon("TriangleAlert", LucideTriangleAlert);
export const Trophy = createIcon("Trophy", LucideTrophy);
export const Upload = createIcon("Upload", LucideUpload);
export const User = createIcon("User", LucideUser);
export const UserCog = createIcon("UserCog", LucideUserCog);
export const Users = createIcon("Users", LucideUsers);
export const Wallet = createIcon("Wallet", LucideWallet);
export const Workflow = createIcon("Workflow", LucideWorkflow);
export const Wrench = createIcon("Wrench", LucideWrench);
export const X = createIcon("X", LucideX);
export const XCircle = createIcon("XCircle", LucideXCircle);
