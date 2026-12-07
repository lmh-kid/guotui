'use client';

import { useState, useEffect, useCallback } from 'react';
import AppLayout from '@/components/app-layout';
import { apiRequest } from '@/lib/api-request';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Loader2, MessageCircle } from 'lucide-react';
import { toast } from 'sonner';
import FangguoLinesTab from '@/components/wallet/fangguo-lines-tab';
import DailySettlementTab from '@/components/wallet/daily-settlement-tab';
import TransactionsTab from '@/components/wallet/transactions-tab';

interface BalanceData {
  balance: string;
  frozen_balance: string;
  total_recharge: string;
  total_consume: string;
}

export default function WalletPage() {
  const [balance, setBalance] = useState<BalanceData | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('lines');
  const [rechargeDialogOpen, setRechargeDialogOpen] = useState(false);

  const fetchBalance = useCallback(async () => {
    try {
      const data = await apiRequest<BalanceData>('/api/balance');
      setBalance(data);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '加载余额失败';
      toast.error(message);
    } finally {
      setBalanceLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchBalance();
    // 手动结算等操作触发余额变化时刷新
    const onBalanceUpdated = () => fetchBalance();
    window.addEventListener('balance-updated', onBalanceUpdated);
    return () => window.removeEventListener('balance-updated', onBalanceUpdated);
  }, [fetchBalance]);

  return (
    <AppLayout>
      <div className="p-4 lg:p-6 max-w-5xl mx-auto">
        {/* 余额卡片 */}
        <Card className="bg-gradient-to-br from-blue-600 to-indigo-600 text-white border-0 shadow-lg mb-6">
          <CardContent className="pt-6 pb-6">
            <div className="flex items-start justify-between">
              <div>
                <p className="text-blue-100 text-sm mb-1">账户余额</p>
                {balanceLoading ? (
                  <div className="flex items-center gap-2">
                    <Loader2 className="w-5 h-5 animate-spin" />
                    <span className="text-2xl">加载中...</span>
                  </div>
                ) : (
                  <p className="text-4xl font-bold">¥{balance?.balance || '0.00'}</p>
                )}
                <p className="text-blue-100 text-sm mt-2">
                  冻结余额：¥{balance?.frozen_balance || '0.00'}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Button
                  className="bg-white text-blue-600 hover:bg-blue-50"
                  onClick={() => setRechargeDialogOpen(true)}
                >
                  <MessageCircle className="w-4 h-4 mr-1" />
                  联系管理员充值
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 mt-6 pt-6 border-t border-white/20">
              <div>
                <p className="text-blue-100 text-xs">累计充值</p>
                <p className="text-xl font-semibold mt-1">¥{balance?.total_recharge || '0.00'}</p>
              </div>
              <div>
                <p className="text-blue-100 text-xs">累计消费</p>
                <p className="text-xl font-semibold mt-1">¥{balance?.total_consume || '0.00'}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* 明细 Tabs */}
        <Card>
          <CardContent className="pt-6">
            <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
              <TabsList className="mb-4">
                <TabsTrigger value="lines">资金明细</TabsTrigger>
                <TabsTrigger value="daily">每日扣款记录</TabsTrigger>
                <TabsTrigger value="tx">账单流水</TabsTrigger>
              </TabsList>

              <TabsContent value="lines">
                <FangguoLinesTab />
              </TabsContent>
              <TabsContent value="daily">
                <DailySettlementTab />
              </TabsContent>
              <TabsContent value="tx">
                <TransactionsTab />
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>

        {/* 充值说明弹窗（自助充值已关闭） */}
        <Dialog open={rechargeDialogOpen} onOpenChange={setRechargeDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>账户充值</DialogTitle>
            </DialogHeader>

            <div className="py-6 flex flex-col items-center text-center gap-3">
              <div className="w-14 h-14 rounded-full bg-blue-50 flex items-center justify-center">
                <MessageCircle className="w-7 h-7 text-blue-600" />
              </div>
              <p className="text-base font-medium text-gray-900">请联系管理员充值</p>
              <p className="text-sm text-gray-500 leading-relaxed">
                系统已关闭自助充值入口。
                <br />
                如需充值，请联系系统管理员，
                <br />
                由管理员在后台为您增加余额。
              </p>
            </div>

            <DialogFooter>
              <Button className="w-full" onClick={() => setRechargeDialogOpen(false)}>
                我知道了
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </AppLayout>
  );
}
